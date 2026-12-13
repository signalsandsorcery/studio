/**
 * S-154 (P0, app-only stopgap) — the plugin QUIET PERIOD.
 *
 * Some plugins (Massive X — proven on today's shipping engine) apply a restored patch
 * ASYNCHRONOUSLY: for seconds after an instance is created, its state reads as the INIT patch,
 * and a project save in that window writes the init patch over the user's sound (8 such nodes were
 * found in 4 of Steve's projects). Until the engine guards every first restore, the app keeps
 * project saves out of that window:
 *   - every engine call that creates a plugin instance or restores a plugin's state (a project
 *     open, a plugin load, a state apply, a chain wake, a scene/track copy, bus/monitor FX) marks
 *     the period — 30 s from the LAST such call (the bridge marks it, so no path can forget);
 *   - an auto-save requested inside it is DEFERRED to its end (coalesced, never dropped);
 *   - a quit / project switch / close WAITS for it (bounded), with a calm notice; a freeze waits
 *     only for ITS track's period (S-157 — a batch never waits on its own previous tracks).
 * Structural: no plugin list — any instance (re)creation counts. Defense in depth that stays
 * valid with any engine fix. Pure module (no electron): the bridge and the main process share it.
 */

/** How long after the last instance (re)creation a project save stays out. */
export const QUIET_PERIOD_MS = 30_000;

/**
 * The engine calls that create plugin instances or restore plugin state. `track.setSoundChainEnabled`
 * counts only when it turns a chain ON (an unfreeze — a dormant chain wakes).
 */
const MARKING_METHODS: ReadonlySet<string> = new Set([
  'project.load',
  'project.new',
  'plugin.load',
  'plugin.loadBuiltIn',
  'plugin.setState',
  'plugin.setRawState',
  'track.materializeChain',
  'track.copyToScene',
  'scene.duplicate',
  'deck.cloneScene',
  'panelBus.loadFx',
  'panelBus.setFxState',
  'masterMonitor.loadFx',
  'masterMonitor.setFxState',
  'arrangement.build',
  'arrangement.setBusFxState',
]);

/** Does this engine call (re)create a plugin instance or restore its state? */
export function marksQuietPeriod(method: string, params: unknown): boolean {
  return quietScopeOf(method, params) !== null;
}

/**
 * S-157: WHICH tracks a marking call concerns. Every marking call opens the GLOBAL period (a
 * project save captures every instance); the per-track scope is what a FREEZE waits on — only its
 * own track's plugins can be caught mid-restore by its snapshot and render. So a freeze batch never
 * waits on its own previous steps (each track's chain enable / state restore marks only that
 * track). 'all' = every track (a project open; a scene / track copy, whose new track ids are
 * unknown here); null = no track (bus / monitor / arrangement FX — not in a track's freeze).
 */
export type QuietScope = { track: string | 'all' | null };

const ALL_TRACK_METHODS: ReadonlySet<string> = new Set(['project.load', 'project.new', 'track.copyToScene', 'scene.duplicate', 'deck.cloneScene']);
const NO_TRACK_METHODS: ReadonlySet<string> = new Set([
  'panelBus.loadFx',
  'panelBus.setFxState',
  'masterMonitor.loadFx',
  'masterMonitor.setFxState',
  'arrangement.build',
  'arrangement.setBusFxState',
]);

/** The scope of a marking call, or null when the call marks nothing. */
export function quietScopeOf(method: string, params: unknown): QuietScope | null {
  const p = params && typeof params === 'object' ? (params as { trackId?: unknown; enabled?: unknown }) : {};
  if (method === 'track.setSoundChainEnabled' && p.enabled !== true) return null;
  if (!MARKING_METHODS.has(method) && method !== 'track.setSoundChainEnabled') return null;
  if (ALL_TRACK_METHODS.has(method)) return { track: 'all' };
  if (NO_TRACK_METHODS.has(method)) return { track: null };
  // A track-scoped call without a trackId: every track, to be safe.
  return { track: typeof p.trackId === 'string' && p.trackId ? p.trackId : typeof p.trackId === 'number' ? String(p.trackId) : 'all' };
}

let periodMs = QUIET_PERIOD_MS;
let now: () => number = Date.now;
let quietUntil = 0;
let lastReason = '';
let allTracksUntil = 0;
let allTracksReason = '';
const trackUntil = new Map<string, number>();
const trackReason = new Map<string, string>();

/**
 * A plugin instance was (re)created or its state restored: no project save for the next period
 * (global), and no freeze of the concerned track(s) (S-157: per track). No scope = every track.
 */
export function markPluginInstancesChanged(reason: string, scope: QuietScope = { track: 'all' }): void {
  const until = now() + periodMs;
  if (until > quietUntil) {
    quietUntil = until;
    lastReason = reason;
  }
  if (scope.track === 'all') {
    if (until >= allTracksUntil) {
      allTracksUntil = until;
      allTracksReason = reason;
    }
  } else if (scope.track && until >= (trackUntil.get(scope.track) ?? 0)) {
    trackUntil.set(scope.track, until);
    trackReason.set(scope.track, reason);
  }
}

/** S-157: milliseconds until THIS track's plugins are past their quiet period (0 = now). */
export function trackQuietRemainingMs(trackId: string): number {
  return Math.max(0, Math.max(allTracksUntil, trackUntil.get(trackId) ?? 0) - now());
}

/** What last extended THIS track's period — its own call, or an every-track one (a project open) when that ends later. */
export function trackQuietReason(trackId: string): string {
  const own = trackUntil.get(trackId) ?? 0;
  return allTracksUntil > own ? allTracksReason : trackReason.get(trackId) ?? allTracksReason;
}

/** Milliseconds until a project save may run again (0 = now). */
export function quietPeriodRemainingMs(): number {
  return Math.max(0, quietUntil - now());
}

/** What last extended the period (logs). */
export function quietPeriodReason(): string {
  return lastReason;
}

export interface QuietWaitOptions {
  /** The bound: past it the caller goes ahead (a quit must end; a freeze refuses). */
  maxWaitMs: number;
  /** Told once, when there is something to wait for (remaining ms). */
  notify?: (remainingMs: number) => void;
  /** Tests: the sleep (defaults to setTimeout). */
  sleep?: (ms: number) => Promise<void>;
}

/** Wait out the quiet period — it may be extended while waiting. 'clear', or 'timeout' at the bound. */
export async function waitForQuietPeriod(opts: QuietWaitOptions): Promise<'clear' | 'timeout'> {
  return waitFor(quietPeriodRemainingMs, opts);
}

/** S-157: wait out ONE track's quiet period (a freeze of that track). */
export async function waitForTrackQuietPeriod(trackId: string, opts: QuietWaitOptions): Promise<'clear' | 'timeout'> {
  return waitFor(() => trackQuietRemainingMs(trackId), opts);
}

async function waitFor(remainingMs: () => number, opts: QuietWaitOptions): Promise<'clear' | 'timeout'> {
  const sleep = opts.sleep ?? ((ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)));
  const started = now();
  let told = false;
  for (;;) {
    const remaining = remainingMs();
    if (remaining <= 0) return 'clear';
    const waited = now() - started;
    if (waited >= opts.maxWaitMs) return 'timeout';
    if (!told) {
      told = true;
      opts.notify?.(remaining);
    }
    await sleep(Math.max(1, Math.min(remaining, opts.maxWaitMs - waited, 1000)));
  }
}

/** Tests: a short period and/or a fake clock; null restores the defaults (and clears the period). */
export function setQuietPeriodForTests(next: { periodMs?: number; now?: () => number } | null): void {
  periodMs = next?.periodMs ?? QUIET_PERIOD_MS;
  now = next?.now ?? Date.now;
  if (!next) resetQuietPeriodForTests();
}

/** Tests: clear the period (global and per track). */
export function resetQuietPeriodForTests(): void {
  quietUntil = 0;
  lastReason = '';
  allTracksUntil = 0;
  allTracksReason = '';
  trackUntil.clear();
  trackReason.clear();
}
