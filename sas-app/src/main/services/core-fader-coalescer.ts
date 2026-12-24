/**
 * S-497 r2 (mgmt ruling on red team S7; r3 after the re-read R1, R3, R4, R8): fader ticks on a core project,
 * coalesced and grouped per drag.
 *
 * A panel calls `setTrackVolume` / `setTrackPan` on every slider change, faster than one core round trip. Sent one
 * by one, each tick queues on the plugin's chain (a core intent, a read-your-writes wait), the fader trails the hand
 * and every other call of the panel waits behind the drag. Here, per (plugin, method, track) and per caller context:
 *   - only the LATEST value is sent, at most once per {@link FADER_COALESCE_MS}, and never while the previous send
 *     is in flight; a tick that arrives during a send is sent right after it (the re-arm), so the drag's final value
 *     always lands and every caller whose tick a send covered gets that send's answer;
 *   - r3 (R1): the send runs in the async context of the LATEST tick it carries (an `AsyncLocalStorage.snapshot()`
 *     taken per tick), never in the context of whoever armed the timer. Ticks from different caller contexts (an
 *     agent's gateway `ui.*` command and the person at the panel) never share a lane, and a change of context on a
 *     fader starts a new drag: they are never one undo step and never take each other's actor;
 *   - one drag is ONE D26 gesture: the token is minted when a tick arrives after {@link FADER_GESTURE_IDLE_MS} of
 *     quiet (the SDK has no gesture begin/end, so the idle gap stands for the pointer-up), when the caller context
 *     changes, or after a programmatic set ({@link endFaderDrag}, r3 R4). The core joins a gesture's entries within
 *     1.5 s of the LAST one (`log.rs` `joins`), so a drag's sends always join; two drags never do. A drag longer
 *     than the core's 256 entries per gesture step (about 7.7 s of continuous coalesced sends) is split by the core.
 *   - r3 (R8): a lane is dropped as soon as it holds nothing to send and nobody waits on it; the drag continues
 *     through the per-fader record (its last tick time, context and drag number).
 */

import { AsyncLocalStorage } from 'async_hooks';
import { pageWrite } from './page-writes';

/** At most one send per lane per this many ms. */
export const FADER_COALESCE_MS = 30;
/** A tick after this much quiet starts a new drag (a new D26 gesture); below the core's 1.5 s join window. */
export const FADER_GESTURE_IDLE_MS = 1_000;

type Send = (args: unknown[], drag: number, step?: string) => Promise<unknown>;
type RunIn = <R>(fn: () => R) => R;

interface Waiter {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}

interface Lane {
  latest: unknown[] | null;
  /** The latest tick's async context: the send runs inside it (R1). */
  runIn: RunIn;
  waiting: Waiter[];
  timer: ReturnType<typeof setTimeout> | null;
  inflight: boolean;
  drag: number;
  /** The step the page named for this press; then the drag number says nothing. */
  step: string | undefined;
  send: Send;
}

/** Per fader: the drag in progress (its caller context, last tick time and number), or none. */
interface Drag {
  context: string;
  lastTickAt: number;
  drag: number;
  ended: boolean;
}

const lanes = new Map<string, Lane>();
const drags = new Map<string, Drag>();
const MAX_DRAGS = 1000;
let dragCounter = 0;
let now: () => number = (): number => Date.now();

function schedule(key: string, lane: Lane): void {
  if (lane.timer !== null || lane.inflight || lane.latest === null) return;
  lane.timer = setTimeout(() => {
    lane.timer = null;
    void flush(key, lane);
  }, FADER_COALESCE_MS);
}

async function flush(key: string, lane: Lane): Promise<void> {
  const args = lane.latest;
  if (args === null) return;
  const waiters = lane.waiting;
  const runIn = lane.runIn;
  const send = lane.send;
  const { drag, step } = lane;
  lane.latest = null;
  lane.waiting = [];
  lane.inflight = true;
  try {
    const v = await runIn(() => send(args, drag, step));
    for (const w of waiters) w.resolve(v);
  } catch (err: unknown) {
    for (const w of waiters) w.reject(err);
  } finally {
    lane.inflight = false;
    // The re-arm: ticks that arrived during the send go out next (R3).
    if (lane.latest !== null) schedule(key, lane);
    else if (lane.waiting.length === 0 && lanes.get(key) === lane) lanes.delete(key);
  }
}

/** The drag a tick belongs to: the current one, or a new one after quiet, a change of context or a programmatic set. */
function dragFor(fader: string, context: string, t: number): number {
  const d = drags.get(fader);
  if (d && !d.ended && d.context === context && t - d.lastTickAt <= FADER_GESTURE_IDLE_MS) {
    d.lastTickAt = t;
    return d.drag;
  }
  if (drags.size >= MAX_DRAGS) drags.clear();
  const next: Drag = { context, lastTickAt: t, drag: ++dragCounter, ended: false };
  drags.set(fader, next);
  return next.drag;
}

/**
 * One fader tick: resolves with the answer of the send that carried this value or a later one. `fader` names the
 * control (plugin, method, track); `context` names the caller context (an execute context's intent id, or the panel).
 * `send` gets the args and the drag number (the caller turns it into the gesture token).
 * `step`: the undo step the page minted at pointer-down. It is the drag, from press to release, however long it rests;
 * no idle time ends it. Without one (the keyboard, a caller that is no pointer) the quiet between ticks decides.
 */
export function coalesceFaderTick(fader: string, context: string, args: unknown[], send: Send, step?: string): Promise<unknown> {
  const drag = step === undefined ? dragFor(fader, context, now()) : 0;
  // One lane per (fader, context, drag or named step): a new drag never rides a send of the last one.
  const key = `${fader}\u0001${context}\u0001${step ?? drag}`;
  let lane = lanes.get(key);
  if (!lane) {
    lane = { latest: null, runIn: AsyncLocalStorage.snapshot(), waiting: [], timer: null, inflight: false, drag, step, send };
    lanes.set(key, lane);
  }
  lane.latest = args;
  lane.runIn = AsyncLocalStorage.snapshot();
  lane.send = send;
  const l = lane;
  const p = new Promise<unknown>((resolve, reject) => {
    l.waiting.push({ resolve, reject });
  });
  schedule(key, lane);
  return pageWrite(p);
}

/** R4: a programmatic (non-coalesced) set of this fader ends its current drag: the next tick starts a new gesture. */
export function endFaderDrag(fader: string): void {
  const d = drags.get(fader);
  if (d) d.ended = true;
}

/** Test seam: the coalescer's clock (null: `Date.now`), and a clean slate. */
export function _resetFaderCoalescerForTests(clock: (() => number) | null = null): void {
  for (const l of lanes.values()) if (l.timer !== null) clearTimeout(l.timer);
  lanes.clear();
  drags.clear();
  dragCounter = 0;
  now = clock ?? ((): number => Date.now());
}

/** Test seam: how many lanes are held (R8). */
export function _faderLaneCountForTests(): number {
  return lanes.size;
}
