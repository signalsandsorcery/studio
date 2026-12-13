/**
 * S-277 — the host side of SDK 3.22.0's `PluginHost.awaitStateApplied`: did a SANDBOXED plugin take the
 * state the host gave it? (S-273: "→ All" left three Kontakt voices empty while every layer said ok.)
 *
 * The engine decides (S-275, a deferred verdict: it re-reads the plugin's live state at +1/+3/+10/+20 s)
 * and says so two ways, both consumed here:
 *   - EVENT first: `pluginStateApplyFailed` {trackId, pluginIndex, appliedBytes, liveBytes, …} the moment
 *     a large state is still near-empty after ~20 s → `not_applied`;
 *   - DIGESTS as the fallback poll: `plugin.getStateDigests` carries, per sandboxed plugin, `applyVerified`
 *     true | false | 'pending' | null and `applyVerdict` {state, appliedBytes, liveBytes, …}.
 * `unsupported` when the engine can't verify this plugin: in-process / built-in (no field), no host apply
 * yet (null), or an engine without the digests. `timeout` when the bound runs out first. Never rejects.
 * Contract pinned by sas-engine's untruncated captures (tests: __tests__/fixtures/s275/).
 */
import type { BridgeResult, PluginStateDigest, PluginStateDigests } from '../../audio-engine/bridge-interface';
import { isEngineFeatureAbsent } from '../../audio-engine/engine-feature-absent';
import { STATE_NOT_APPLIED, type StateApplyVerdict } from '../../shared/types/plugin-sdk.types';

export const STATE_APPLY_FAILED_EVENT = 'pluginStateApplyFailed';
/**
 * S-277b: 45 s (the SDK's LINKED_APPLY_VERDICT_TIMEOUT_MS). The engine decides ~20 s after a write, but
 * in a serial "→ All" each write waits for the ones before it: sas-engine measured a target's verdict at
 * ≈ 0.55 s × N + 20 s into an N-voice broadcast (22.4–22.9 s for 5 Kontakt voices, ~28 s at 15). At
 * 30 s a big ensemble's last parts came back `timeout` — read as applied.
 */
export const DEFAULT_STATE_APPLY_TIMEOUT_MS = 45_000;

export interface StateApplyEngine {
  getPluginStateDigests(trackIds: string[]): Promise<BridgeResult<PluginStateDigests>>;
}

export type EngineEventListener = (event: { eventName: string; params: Record<string, unknown> }) => void;

export interface AwaitStateAppliedDeps {
  /** Engine events; defaults to the shared engine's. */
  onEvent?: (listener: EngineEventListener) => (() => void) | Promise<() => void>;
  /** The poll interval (tests shorten it). */
  pollMs?: number;
}

/** The fields of a `pluginStateApplyFailed` event (S-275), read defensively. */
export interface StateApplyFailedEvent {
  trackId: string | null;
  pluginId: string | null;
  pluginIndex: number | null;
  name: string;
  appliedBytes?: number;
  liveBytes?: number;
  waitedMs?: number;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export function parseStateApplyFailed(params: Record<string, unknown> | undefined | null): StateApplyFailedEvent | null {
  if (!params || typeof params !== 'object') return null;
  if (params.errorCode !== undefined && params.errorCode !== STATE_NOT_APPLIED) return null;
  const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : typeof v === 'number' ? String(v) : null);
  return {
    trackId: str(params.trackId),
    pluginId: str(params.pluginId),
    pluginIndex: typeof params.pluginIndex === 'number' ? params.pluginIndex : null,
    name: typeof params.name === 'string' && params.name.length > 0 ? params.name : 'A plugin',
    ...(num(params.appliedBytes) !== undefined ? { appliedBytes: num(params.appliedBytes) } : {}),
    ...(num(params.liveBytes) !== undefined ? { liveBytes: num(params.liveBytes) } : {}),
    ...(num(params.waitedMs) !== undefined ? { waitedMs: num(params.waitedMs) } : {}),
  };
}

const notApplied = (appliedBytes?: number, liveBytes?: number): StateApplyVerdict => ({
  status: 'not_applied',
  errorCode: STATE_NOT_APPLIED,
  ...(appliedBytes !== undefined ? { appliedBytes } : {}),
  ...(liveBytes !== undefined ? { liveBytes } : {}),
});

/** One plugin's digest entry → a final verdict, or 'pending' (keep waiting). */
export function verdictOfDigest(p: PluginStateDigest | undefined): StateApplyVerdict | 'pending' {
  if (!p || !('applyVerified' in p)) return { status: 'unsupported' }; // in-process / built-in / an older engine
  const v = p.applyVerified;
  if (v === true) return { status: 'verified' };
  if (v === false) return notApplied(num(p.applyVerdict?.appliedBytes), num(p.applyVerdict?.liveBytes));
  if (v === 'pending') return 'pending';
  return { status: 'unsupported' }; // null: no host apply yet — nothing to verify
}

async function defaultOnEvent(listener: EngineEventListener): Promise<() => void> {
  try {
    const { onSharedEngineEvent } = await import('../../audio-engine/engine-client');
    return onSharedEngineEvent(listener as never);
  } catch {
    return (): void => undefined;
  }
}

/** Read the plugin's digest entry: the entry, 'gone' (track/slot missing), or 'unsupported' (no digests). */
async function readDigest(engine: StateApplyEngine, trackId: string, pluginIndex: number): Promise<PluginStateDigest | 'gone' | 'unsupported' | 'unreadable'> {
  let res: BridgeResult<PluginStateDigests>;
  try {
    res = await engine.getPluginStateDigests([trackId]);
  } catch {
    return 'unreadable';
  }
  // S-468 H3: decided by errorCode (METHOD_NOT_FOUND / NOT_AVAILABLE); the message text is only a fallback
  // for an engine that sends no code, so a reworded message can no longer turn into a 45 s poll to timeout.
  if (!res.ok || !res.data) {
    return isEngineFeatureAbsent(res) || /method not found|unknown method/i.test(String(res.error ?? '')) ? 'unsupported' : 'unreadable';
  }
  const track = res.data.tracks.find((t) => String(t.trackId) === trackId);
  if (!track || 'error' in track) return 'gone';
  return track.plugins.find((p) => p.index === pluginIndex) ?? 'gone';
}

/**
 * The verdict for the latest host state write on (engine) track `trackId`, slot `pluginIndex`.
 * Subscribes BEFORE the first read, so an event can't slip between them.
 */
export async function awaitStateAppliedVerdict(
  engine: StateApplyEngine,
  trackId: string,
  pluginIndex: number,
  timeoutMs: number = DEFAULT_STATE_APPLY_TIMEOUT_MS,
  deps: AwaitStateAppliedDeps = {}
): Promise<StateApplyVerdict> {
  const heard: { failed: StateApplyFailedEvent | null; wake: (() => void) | null } = { failed: null, wake: null };
  const listener: EngineEventListener = (event): void => {
    if (event.eventName !== STATE_APPLY_FAILED_EVENT) return;
    const e = parseStateApplyFailed(event.params);
    if (!e || e.trackId !== trackId || (e.pluginIndex !== null && e.pluginIndex !== pluginIndex)) return;
    heard.failed = e;
    heard.wake?.();
  };
  let unsubscribe: () => void = (): void => undefined;
  try {
    unsubscribe = await (deps.onEvent ? deps.onEvent(listener) : defaultOnEvent(listener));
  } catch {
    /* no events: the poll alone decides */
  }
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const pollMs = deps.pollMs ?? 1000;
  /** The event, read fresh each time (the listener sets it between awaits). */
  const eventVerdict = (): StateApplyVerdict | null => {
    const e = heard.failed;
    return e ? notApplied(e.appliedBytes, e.liveBytes) : null;
  };
  try {
    for (;;) {
      const early = eventVerdict();
      if (early) return early;
      const entry = await readDigest(engine, trackId, pluginIndex);
      const late = eventVerdict();
      if (late) return late;
      // No digests on this engine, or the track / slot isn't there: nothing can be verified.
      if (entry === 'unsupported' || entry === 'gone') return { status: 'unsupported' };
      if (entry !== 'unreadable') {
        const v = verdictOfDigest(entry);
        if (v !== 'pending') return v;
      }
      if (Date.now() >= deadline) return { status: 'timeout' };
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(0, Math.min(pollMs, deadline - Date.now())));
        heard.wake = (): void => {
          clearTimeout(timer);
          resolve();
        };
      });
      heard.wake = null;
    }
  } catch {
    return { status: 'unsupported' }; // never rejects: "can't tell"
  } finally {
    try {
      unsubscribe();
    } catch {
      /* already gone */
    }
  }
}
