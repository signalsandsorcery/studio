/**
 * T3 (the trial path, finding (4)): the engine core's plugin scan on its first start.
 *
 * The core keeps its own scan record (`~/Library/Application Support/sas-core/`), empty on a first run. When the core
 * serves `plugin.scan` (the `pluginScan` capability) and its record answers empty, the app runs ONE rescan with a
 * progress toast, and hands the result to the plugin scan cache. When the core does not serve `plugin.scan` yet, the
 * app says so once and the core's lists stay empty.
 *
 * Runs only once the first new-engine open has finished ({@link armCoreFirstScan}, S-549 S6): never during an open.
 *
 * S-555: the core's FIRST plain `plugin.scan` of each start walks every plugin (S-551), so it gets the long bound,
 * not the 60 s of a known-list read (it used to time out, and the toast came ~60 s late). The scanning toast shows
 * the core's `event.pluginScanProgress` ({@link CoreScanView}, updated in place) and offers Cancel
 * (`plugin.cancelScan`); it appears at the first probe, so a start with a known record shows nothing.
 */


export interface ScanReply {
  ok: boolean;
  data?: unknown[];
  error?: string;
  /** the engine's typed `error.data.errorCode` (`PLUGIN_SCAN_STALLED`, `PLUGIN_SCAN_REFUSED`), or `RPC_TIMEOUT` */
  errorCode?: string;
  /** `error.data.retryable` (the app's mapping) */
  retryable?: boolean;
  /** `error.data.details`: the core puts `{retryable, why}` here (crates/wire codes.rs `RpcError::typed`) */
  details?: unknown;
}

export interface CoreFirstScanToast {
  type: 'info' | 'success' | 'warning';
  title: string;
  message: string;
  duration?: number;
}

/**
 * S-555: the core's `event.pluginScanProgress` (core-only; sas-engine-core `crates/core/src/plugin_scan.rs`, ADR 0005
 * "As built: the plugin.scan facade"): `{phase, done, total, probed, elapsedMs, path?}` while it runs (`walking`, then
 * `probing` before a probe, at most every 250 ms), then one end (`done`, `cancelled`, `stopped`, `refused`, `failed`;
 * the last two with `reason`; every end with `pruned`).
 */
export interface PluginScanProgress {
  phase: string;
  done: number;
  total: number;
  probed: number;
  elapsedMs: number;
  path?: string;
  reason?: string;
  pruned?: number;
}

/** S-555: what the scanning toast shows (one persistent toast, updated in place; `active: false` takes it away). */
export interface CoreScanView {
  active: boolean;
  title: string;
  message: string;
  /** a Cancel button (plugin.cancelScan) */
  cancellable: boolean;
}

export interface CoreFirstScanDeps {
  /** the running engine serves plugin.scan (engine-capabilities.ts `pluginScan`) */
  canScan(): boolean;
  /** `rescan` absent = the plain request (which, on the core, walks on its first call of each start) */
  scan(opts: { rescan?: true; timeoutMs: number }): Promise<ScanReply>;
  /** the result into the plugin scan cache */
  populate(descriptors: unknown[]): void;
  toast(t: CoreFirstScanToast): void;
  /** S-555: the scanning toast (shown, updated, taken away) */
  view(v: CoreScanView): void;
  /** S-555: subscribe to the core's raw `pluginScanProgress` params; returns the unsubscribe */
  onProgress?(listener: (params: Record<string, unknown>) => void): () => void;
  /** S-555: `plugin.cancelScan`; true when the core had a walk to stop */
  cancel?(): Promise<boolean>;
  /** S-555 r3: the scan's engine link is up; down for {@link LINK_LOST_MS} ends the run (its reply would never come) */
  alive?(): boolean;
  log(message: string): void;
  warn(message: string): void;
}

/**
 * A first scan probes every plugin out of process: far longer than the 60 s of a known-list read. S-555: the core's
 * FIRST plain `plugin.scan` of each start is that walk too (OQ-5, C++'s rule), so both requests here use it; the
 * core answers every request by 14 min 10 s (its own deadline), inside this bound.
 */
export const CORE_FIRST_SCAN_TIMEOUT_MS = 15 * 60 * 1000;

/** S-555: the scanning toast appears at the first probe, or when the plain request has not answered by then. */
export const SHOW_SCAN_AFTER_MS = 3000;

export type CoreFirstScanOutcome = 'not-served' | 'known' | 'scanned' | 'cancelled' | 'stopped' | 'failed';

/** S-555 r3: a run whose engine link is down this long is ended (a dropped socket never answers its request). */
export const LINK_LOST_MS = 10_000;
const ALIVE_POLL_MS = 2000;
/**
 * S-555 r3 (S3): how long "pending" (armed, not started) may keep the plugin scan cache from asking, when no open is
 * in progress (the welcome screen, a failed open): after it a plain read starts the first scan (or, never armed,
 * asks the core itself). (r4 R3-N4) Intended: past the cap the walk may overlap an open that starts later; the cap
 * only keeps it out of the first open and of an open already in flight.
 */
export const PENDING_CAP_MS = 30_000;

/** What a list says that is empty because the plug-ins are still being looked for. */
export const STILL_LOOKING = 'Lab is still looking for plug-ins.';

/**
 * One first-scan run. `abort` settles it at once (outcome `failed`, toast taken away) and leaves its hung request
 * behind: whatever that request does later is muted (the run's deps become no-ops), so it can never touch the cache,
 * the toast or the next run.
 */
interface Run {
  aborted: boolean;
  cleanup: () => void;
  settle: (o: CoreFirstScanOutcome) => void;
}

let notServedSaid = false;
let inFlight: Promise<CoreFirstScanOutcome> | null = null;
let current: Run | null = null;
/** S-555 r2: this core start's first scan has ended (any outcome); a new connect (re-arm) clears it. */
let settled = false;
/** How many engine starts have armed a first scan: tells one start's pending scan from the next one's. */
let starts = 0;
let cancelRun: { run: Run; fn: () => Promise<boolean> } | null = null;

export const FIRST_SCAN_START_TITLE = 'Scanning your plugins for the new engine';
export const FIRST_SCAN_START_MESSAGE =
  'The first start of the new engine looks at every installed plugin once. This can take a few minutes; your projects are not affected.';
export const NOT_SERVED_TITLE = 'The new engine cannot list plugins yet';
export const NOT_SERVED_MESSAGE =
  "This build of the new engine does not scan plugins, so its plugin lists are empty. The plugin list you already have is unchanged.";

const END_PHASES: ReadonlySet<string> = new Set(['done', 'cancelled', 'stopped', 'refused', 'failed']);

/** The core's event params, checked (a malformed event is dropped, never thrown). */
export function parsePluginScanProgress(params: Record<string, unknown>): PluginScanProgress | null {
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const phase = params.phase;
  const done = num(params.done);
  const total = num(params.total);
  const probed = num(params.probed);
  const elapsedMs = num(params.elapsedMs);
  if (typeof phase !== 'string' || done === null || total === null || probed === null || elapsedMs === null) return null;
  const out: PluginScanProgress = { phase, done, total, probed, elapsedMs };
  if (typeof params.path === 'string') out.path = params.path;
  if (typeof params.reason === 'string') out.reason = params.reason;
  const pruned = num(params.pruned);
  if (pruned !== null) out.pruned = pruned;
  return out;
}

/** The bundle's name from its path (`/…/Serum.vst3` or `C:\…\Serum.vst3` → `Serum`). */
function bundleName(path: string): string {
  const posix = /^(?:[A-Za-z]:|\\)/u.test(path) ? path.replace(/\\/gu, '/') : path;
  const base = posix.replace(/\/+$/, '').split('/').pop() ?? path;
  return base.replace(/\.vst3$/i, '');
}

/** The scanning toast's line for the latest progress (none yet: the start text). */
export function scanProgressMessage(p: PluginScanProgress | null): string {
  if (!p) return FIRST_SCAN_START_MESSAGE;
  if (p.phase === 'walking') return 'Looking for installed plugins...';
  if (p.phase === 'probing') {
    if (p.total === 0) return 'Checking plugins...';
    const at = Math.min(p.done + 1, p.total);
    const name = p.path ? `: ${bundleName(p.path)}` : '';
    return `Checking plugin ${at} of ${p.total}${name}`;
  }
  return FIRST_SCAN_START_MESSAGE;
}

/** One run per core start (concurrent callers share it). Never throws. */
export function runCoreFirstScan(deps: CoreFirstScanDeps): Promise<CoreFirstScanOutcome> {
  if (!inFlight) {
    let settle: (o: CoreFirstScanOutcome) => void = () => undefined;
    const aborted = new Promise<CoreFirstScanOutcome>((r) => (settle = r));
    const run: Run = { aborted: false, cleanup: () => undefined, settle };
    current = run;
    inFlight = Promise.race([firstScan(muted(deps, run), deps, run), aborted]).finally(() => {
      if (current !== run) return; // aborted: the abort already reset the state for the next run
      current = null;
      inFlight = null;
      settled = true;
    });
  }
  return inFlight;
}

/** The run's deps, muted once it is aborted (its hung request may still answer, much later). */
function muted(deps: CoreFirstScanDeps, run: Run): CoreFirstScanDeps {
  const live = <A extends unknown[]>(f: (...a: A) => void) => (...a: A): void => {
    if (!run.aborted) f(...a);
  };
  return {
    ...deps,
    populate: live((d: unknown[]) => deps.populate(d)),
    toast: live((t: CoreFirstScanToast) => deps.toast(t)),
    view: live((v: CoreScanView) => deps.view(v)),
    log: live((m: string) => deps.log(m)),
    warn: live((m: string) => deps.warn(m)),
  };
}

/**
 * S-555 r3 (B1): end the running first scan NOW: a re-arm (a new connect, a heal), or its link lost. A dropped
 * socket's request is never rejected (closeSocket retires the instance and leaves it to its timeout, 15 min here),
 * so without this the toast, Cancel and the cache's wait would hang on it, and the new start's first scan would never
 * run. Outcome `failed`; the state is left `pending` for the next start. False when nothing runs.
 * (r4 R3-N1) The aborted request itself is not cancelled: it stays in its engine client's `pendingRequests` until its
 * own 15 min timer fires (or the instance is shut down); its answer, if any, is muted.
 */
export function abortCoreFirstScan(reason: string, deps?: Pick<CoreFirstScanDeps, 'toast' | 'warn'>): boolean {
  const run = current;
  if (!run) return false;
  current = null;
  inFlight = null;
  settled = false;
  if (cancelRun?.run === run) cancelRun = null;
  run.cleanup();
  run.aborted = true;
  deps?.warn(`[CoreFirstScan] the first scan was ended: ${reason}`);
  run.settle('failed');
  return true;
}

/**
 * S-555 r2: where this core start's first scan is, for the plugin scan cache (plugin-scan-cache.ts), so its own reads
 * never race the first walk: `pending` (armed, not started: a plain plugin.scan now would START the walk, maybe
 * during an open), `running` (await {@link coreFirstScanInFlight}; it fills the cache), `settled` (the core's record
 * answers a plain request at once).
 */
export type CoreFirstScanPhase = 'pending' | 'running' | 'settled';

export function coreFirstScanPhase(): CoreFirstScanPhase {
  if (inFlight) return 'running';
  return settled ? 'settled' : 'pending';
}

/** Which engine start the first scan belongs to. */
export function coreFirstScanStart(): number {
  return starts;
}

/** S-555 r2: the running first scan (never rejects), or null. */
export function coreFirstScanInFlight(): Promise<CoreFirstScanOutcome> | null {
  return inFlight;
}

/**
 * #560: wait at most `ms` for this core start's first scan to end, without ever starting it (S-549 S6 still decides
 * when it starts). Running: its run. Pending and armed: until the idle tick starts it and it ends. True once it has
 * ended (at once when it already had); false past `ms`, or when nothing is armed or running (nothing would end it).
 */
export async function coreFirstScanEndedWithin(ms: number, pollMs = 100): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (!inFlight && (settled || !armedStart)) return settled;
    const left = deadline - Date.now();
    if (left <= 0) return false;
    const running = inFlight;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, running ? left : Math.min(pollMs, left));
      (t as { unref?: () => void }).unref?.();
      running?.then(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

/**
 * S-555: the scanning toast's Cancel: `plugin.cancelScan` on the running first scan. The core stops before its next
 * probe and answers the list as it stands. False when no first scan runs, or the core had nothing to stop (r3 S4:
 * then the run is NOT marked cancelled).
 */
export async function cancelCoreFirstScan(): Promise<boolean> {
  const c = cancelRun;
  if (!c) return false;
  try {
    return await c.fn();
  } catch {
    return false;
  }
}

interface RunState {
  shown: boolean;
  cancelRequested: boolean;
  last: PluginScanProgress | null;
  end: PluginScanProgress | null;
}

function count(n: number): string {
  return `${n} plugin${n === 1 ? '' : 's'}`;
}

/** The typed refusal says not to retry (`retryable: false`, top-level or in `details`), or it is the core's refusal. */
function notRetryable(r: ScanReply): boolean {
  const d = r.details;
  const inDetails = d !== null && typeof d === 'object' ? (d as { retryable?: unknown }).retryable : undefined;
  return r.retryable === false || inDetails === false || r.errorCode === 'PLUGIN_SCAN_REFUSED';
}

const ENDED_BADLY: ReadonlySet<string> = new Set(['refused', 'failed']);

/** `deps` muted once the run is aborted; `raw` only for the run's own cleanup (it must reach the toast). */
async function firstScan(deps: CoreFirstScanDeps, raw: CoreFirstScanDeps, runRef: Run): Promise<CoreFirstScanOutcome> {
  if (!deps.canScan()) {
    deps.log('[CoreFirstScan] the engine core does not serve plugin.scan: no core plugin list this run');
    if (!notServedSaid) {
      notServedSaid = true;
      deps.toast({ type: 'info', title: NOT_SERVED_TITLE, message: NOT_SERVED_MESSAGE, duration: 10000 });
    }
    deps.populate([]);
    return 'not-served';
  }

  const run: RunState = { shown: false, cancelRequested: false, last: null, end: null };
  const cancellable = typeof deps.cancel === 'function';
  const show = (): void => {
    run.shown = true;
    deps.view({ active: true, title: FIRST_SCAN_START_TITLE, message: scanProgressMessage(run.last), cancellable });
  };
  const unsubscribe = deps.onProgress?.((params) => {
    if (runRef.aborted) return;
    const p = parsePluginScanProgress(params);
    if (!p) return;
    if (END_PHASES.has(p.phase)) {
      run.end = p;
      return;
    }
    run.last = p;
    // A walk that probes nothing (a known record) never shows; the first probe does.
    if (run.shown || p.phase === 'probing') show();
  });
  const showTimer = setTimeout(() => {
    if (!run.shown) show();
  }, SHOW_SCAN_AFTER_MS);
  (showTimer as { unref?: () => void }).unref?.();
  // r3 B1: a link down for LINK_LOST_MS ends the run (its request would hang to its 15 min bound).
  let downSince: number | null = null;
  const aliveTimer = deps.alive
    ? setInterval(() => {
        if (deps.alive?.() !== false) {
          downSince = null;
          return;
        }
        downSince ??= Date.now();
        if (Date.now() - downSince >= LINK_LOST_MS && current === runRef) {
          if (run.shown) {
            raw.toast({
              type: 'warning',
              title: 'Plugin scan interrupted',
              message: 'The new engine stopped answering. Its plugin scan runs again when it is back.',
              duration: 10000,
            });
          }
          abortCoreFirstScan('the engine link was lost', raw);
        }
      }, ALIVE_POLL_MS)
    : null;
  (aliveTimer as { unref?: () => void } | null)?.unref?.();
  let cleaned = false;
  runRef.cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    clearTimeout(showTimer);
    if (aliveTimer) clearInterval(aliveTimer);
    unsubscribe?.();
    if (cancelRun?.run === runRef) cancelRun = null;
    if (run.shown) raw.view({ active: false, title: FIRST_SCAN_START_TITLE, message: '', cancellable: false });
  };
  if (deps.cancel) {
    const cancel = deps.cancel;
    cancelRun = {
      run: runRef,
      fn: async (): Promise<boolean> => {
        // r3 S4: only a cancel the core took marks the run cancelled
        const took = await cancel();
        if (took && !runRef.aborted) run.cancelRequested = true;
        return took;
      },
    };
  }

  // A getter: the progress listener changes run.end while a request is awaited.
  const endPhase = (): string | undefined => run.end?.phase;
  const cancelled = (): boolean => run.cancelRequested || endPhase() === 'cancelled';
  const endCancelled = (data: unknown[]): CoreFirstScanOutcome => {
    deps.populate(data);
    deps.log(`[CoreFirstScan] the first scan was cancelled with ${data.length} plugins listed`);
    deps.toast({
      type: 'info',
      title: 'Plugin scan cancelled',
      message: `The new engine lists the ${count(data.length)} it reached; it looks at the rest at its next start.`,
      duration: 8000,
    });
    return 'cancelled';
  };
  const endListed = (data: unknown[], stopped: boolean): CoreFirstScanOutcome => {
    deps.populate(data);
    if (stopped) {
      deps.toast({
        type: 'warning',
        title: 'Plugin scan stopped at its time limit',
        message: `The new engine lists the ${count(data.length)} it reached; it looks at the rest at its next start.`,
        duration: 12000,
      });
      return 'stopped';
    }
    deps.toast({ type: 'success', title: 'Plugin scan finished', message: `The new engine found ${count(data.length)}.`, duration: 6000 });
    return 'scanned';
  };
  /** r3 S1: the walk ended `refused` / `failed` but the reply still carried the record's list: keep it, say so. */
  const endBadlyWithList = (data: unknown[]): CoreFirstScanOutcome => {
    const why = run.end?.reason ?? run.end?.phase ?? 'unknown';
    deps.populate(data);
    deps.warn(`[CoreFirstScan] the first scan ended ${run.end?.phase ?? '?'} (${why}); keeping the ${data.length} plugins the record lists`);
    deps.toast({
      type: 'warning',
      title: 'Plugin scan did not finish',
      message: `The new engine could not scan your plugins (${why}). It lists the ${count(data.length)} it knew; it tries again at its next start.`,
      duration: 12000,
    });
    return 'failed';
  };
  const endFailed = (error: string | undefined): CoreFirstScanOutcome => {
    deps.warn(`[CoreFirstScan] the first scan failed: ${error ?? 'no data'}`);
    deps.populate([]);
    deps.toast({
      type: 'warning',
      title: 'Plugin scan did not finish',
      message: `The new engine could not scan your plugins (${error ?? 'no answer'}). It tries again at its next start.`,
      duration: 12000,
    });
    return 'failed';
  };

  try {
    // S-555: the plain request walks on the core's first call of each start, so it gets the long bound too.
    const known = await deps.scan({ timeoutMs: CORE_FIRST_SCAN_TIMEOUT_MS });
    if (runRef.aborted) return 'failed';
    const walked = endPhase() !== undefined;
    if (known.ok && Array.isArray(known.data)) {
      if (cancelled()) return endCancelled(known.data);
      if (endPhase() === 'stopped') return endListed(known.data, true);
      if (ENDED_BADLY.has(endPhase() ?? '')) return endBadlyWithList(known.data);
      if (known.data.length > 0 || walked) {
        if (run.shown) return endListed(known.data, false);
        deps.populate(known.data);
        deps.log(`[CoreFirstScan] the core's scan record lists ${known.data.length} plugins`);
        return 'known';
      }
    }
    if (!known.ok) {
      if (cancelled()) return endCancelled([]);
      // A request that ran out its bound is not asked again at once (a second one would wait as long), nor one the
      // core refused as not retryable (r3 S2: PLUGIN_SCAN_REFUSED, `retryable: false`).
      if (known.errorCode === 'RPC_TIMEOUT' || known.errorCode === 'PLUGIN_SCAN_STALLED' || notRetryable(known)) {
        return endFailed(known.error ?? known.errorCode);
      }
      deps.warn(`[CoreFirstScan] plugin.scan failed (${known.error ?? 'unknown'}); scanning once`);
    }
    // An empty list from a request that did not walk (no end event: a core without the progress event), or a quick
    // retryable failure: one rescan, as before.
    run.end = null;
    if (!run.shown) show();
    const scanned = await deps.scan({ rescan: true, timeoutMs: CORE_FIRST_SCAN_TIMEOUT_MS });
    if (runRef.aborted) return 'failed';
    if (cancelled()) return endCancelled(scanned.ok && Array.isArray(scanned.data) ? scanned.data : []);
    if (!scanned.ok || !Array.isArray(scanned.data)) return endFailed(scanned.error);
    if (ENDED_BADLY.has(endPhase() ?? '')) return endBadlyWithList(scanned.data);
    return endListed(scanned.data, endPhase() === 'stopped');
  } catch (err: unknown) {
    deps.warn(`[CoreFirstScan] ${err instanceof Error ? err.message : String(err)}`);
    deps.populate([]);
    return 'failed';
  } finally {
    runRef.cleanup();
  }
}

let armed: ReturnType<typeof setTimeout> | null = null;
let armedStart: (() => Promise<unknown>) | null = null;
let armedBusy: () => boolean = () => false;
let armedAt = 0;
/** This engine start has finished a scan that somebody else asked for: a plain request now answers from the record. */
let recordReady = false;
let unarmedPendingSince: number | null = null;

/**
 * S-549 S6: the first scan never races an open. The connect ARMS it; it starts at the first moment the app is idle
 * with a new-engine project open (`idle()`: a core project open, none opening, no project transition in flight),
 * checked every `everyMs`. A new connect re-arms (the previous one is dropped). Returns the disarm.
 *
 * S-555 r3: a re-arm is a new core start (a new connect, or the same instance healed): a first scan still running
 * from the previous start is ended ({@link abortCoreFirstScan}), and the state goes back to `pending`. `busy()` (an
 * open or a project transition in flight) is what {@link corePendingRead} honours past {@link PENDING_CAP_MS}.
 */
export function armCoreFirstScan(
  start: () => Promise<unknown>,
  idle: () => boolean,
  everyMs = 2000,
  busy: () => boolean = () => false,
): () => void {
  abortCoreFirstScan('a new engine start');
  disarmCoreFirstScan();
  settled = false;
  starts += 1;
  armedStart = start;
  armedBusy = busy;
  armedAt = Date.now();
  recordReady = false;
  unarmedPendingSince = null;
  const tick = (): void => {
    armed = null;
    if (idle() || (recordReady && !busy())) {
      fireArmed();
      return;
    }
    armed = setTimeout(tick, everyMs);
    (armed as { unref?: () => void }).unref?.();
  };
  armed = setTimeout(tick, everyMs);
  (armed as { unref?: () => void }).unref?.();
  return disarmCoreFirstScan;
}

/**
 * The engine's scan events while no first scan runs. A scan that finished, whoever asked for it (a synth that was
 * loaded too early starts one), leaves nothing to wait for: the armed first scan only reads the list then, so it
 * starts at once, or when the open or the transition in flight is over. So "is the scan done" has one answer,
 * {@link coreFirstScanPhase}, for the lists, for a new track and for a generated part.
 */
export function noteCoreScanProgress(params: Record<string, unknown>): void {
  if (inFlight || !armedStart || parsePluginScanProgress(params)?.phase !== 'done') return;
  recordReady = true;
  if (!armedBusy()) fireArmed();
}

function fireArmed(): void {
  const start = armedStart;
  disarmCoreFirstScan();
  if (start) void start().catch(() => undefined);
}

export function disarmCoreFirstScan(): void {
  if (armed) clearTimeout(armed);
  armed = null;
  armedStart = null;
}

/**
 * S-555 r3 (S3): a plain read of the plugin scan cache while the first scan is `pending`:
 * - `wait`: do not ask now (an open or a transition is in flight, or the first scan is armed for less than
 *   {@link PENDING_CAP_MS}); serve what is there, uncached;
 * - `started`: the armed first scan was started now (no open came: the welcome screen, a failed open), with its
 *   toast; wait for it like a running one;
 * - `ask`: nothing is armed (the start's wiring failed) and the cap has passed: the cache asks the core itself, on
 *   the long bound.
 */
export function corePendingRead(now: number = Date.now()): 'wait' | 'started' | 'ask' {
  if (armedStart) {
    if (armedBusy() || now - armedAt < PENDING_CAP_MS) return 'wait';
    fireArmed();
    return inFlight ? 'started' : 'wait';
  }
  unarmedPendingSince ??= now;
  return now - unarmedPendingSince >= PENDING_CAP_MS ? 'ask' : 'wait';
}

/** Test seam. */
export function _resetCoreFirstScanForTests(): void {
  notServedSaid = false;
  if (current) {
    current.cleanup();
    current.aborted = true;
    current.settle('failed');
  }
  current = null;
  inFlight = null;
  settled = false;
  cancelRun = null;
  armedBusy = () => false;
  armedAt = 0;
  unarmedPendingSince = null;
  disarmCoreFirstScan();
}
