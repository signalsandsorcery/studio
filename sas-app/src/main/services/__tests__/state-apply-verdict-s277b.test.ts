/**
 * @jest-environment node
 *
 * S-277b — a long "→ All": the engine judges a target ≈ 0.55 s × N + 20 s into an N-voice broadcast
 * (sas-engine measured 22.4–22.9 s for 5 Kontakt voices, ~28 s at 15). At the old 30 s default a big
 * ensemble's last parts came back `timeout`, which the broadcast reads as applied. The default is
 * 45 s now (the SDK's LINKED_APPLY_VERDICT_TIMEOUT_MS): a target ignored and judged at 40 s is
 * `not_applied`, on the digests poll or the event. Digests: sas-engine's captured S-275 replies.
 */
import * as fs from 'fs';
import * as path from 'path';

import type { BridgeResult, PluginStateDigest, PluginStateDigests } from '../../../audio-engine/bridge-interface';
import {
  awaitStateAppliedVerdict,
  DEFAULT_STATE_APPLY_TIMEOUT_MS,
  STATE_APPLY_FAILED_EVENT,
  type EngineEventListener,
  type StateApplyEngine,
} from '../state-apply-verdict';
import type { StateApplyVerdict } from '../../../shared/types/plugin-sdk.types';

const fx = <T>(name: string): T => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 's275', name), 'utf8')) as T;
const EVENT = fx<{ event: string; params: Record<string, unknown> }>('s275-event-pluginStateApplyFailed.json');
const NOT_APPLIED = fx<PluginStateDigests>('s275-getStateDigests-notApplied.json');
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** The captured digests with track 1017's Rift (slot 2) still deciding. */
function pending(): PluginStateDigests {
  const d = clone(NOT_APPLIED);
  const track = d.tracks[0];
  if (!('plugins' in track)) throw new Error('the capture has no plugins');
  const rift: PluginStateDigest = track.plugins[2];
  rift.applyVerified = 'pending';
  if (rift.applyVerdict) rift.applyVerdict.state = 'pending';
  return d;
}

/** The engine's digests: `pending` until `judgedAtMs` after the start, then the captured not-applied reply. */
function engineJudgingAt(judgedAtMs: number | null): StateApplyEngine & { reads: number } {
  const start = Date.now();
  const e = {
    reads: 0,
    getPluginStateDigests: async (): Promise<BridgeResult<PluginStateDigests>> => {
      e.reads += 1;
      const judged = judgedAtMs !== null && Date.now() - start >= judgedAtMs;
      return { ok: true, data: judged ? clone(NOT_APPLIED) : pending() };
    },
  };
  return e;
}

function events(): { onEvent: (l: EngineEventListener) => () => void; emit: (eventName: string, params: Record<string, unknown>) => void } {
  const listeners = new Set<EngineEventListener>();
  return {
    onEvent: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    emit: (eventName, params) => {
      for (const l of [...listeners]) l({ eventName, params });
    },
  };
}

/** Run the waiter with its DEFAULT timeout under fake time; the result once settled, else 'unsettled'. */
function track(promise: Promise<StateApplyVerdict>): { result: () => StateApplyVerdict | 'unsettled' } {
  let settled: StateApplyVerdict | 'unsettled' = 'unsettled';
  void promise.then((v) => {
    settled = v;
  });
  return { result: () => settled };
}

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-10-07T12:00:00Z') });
});
afterEach(() => {
  jest.useRealTimers();
});

describe('S-277b: the default wait covers a long serial broadcast', () => {
  it('the default is 45 s (the SDK broadcast passes the same)', () => {
    expect(DEFAULT_STATE_APPLY_TIMEOUT_MS).toBe(45_000);
  });

  it('a target judged not-applied at 40 s (the digests poll) is not_applied — not timeout', async () => {
    const engine = engineJudgingAt(40_000);
    const run = track(awaitStateAppliedVerdict(engine, '1017', 2, undefined, { onEvent: events().onEvent }));
    await jest.advanceTimersByTimeAsync(30_000);
    expect(run.result()).toBe('unsettled'); // the old default would have said timeout here
    await jest.advanceTimersByTimeAsync(11_000);
    expect(run.result()).toEqual({ status: 'not_applied', errorCode: 'STATE_NOT_APPLIED', appliedBytes: 307200, liveBytes: 12229 });
  });

  it('a target judged at 40 s by the EVENT is not_applied at once', async () => {
    const bus = events();
    const run = track(awaitStateAppliedVerdict(engineJudgingAt(null), '1017', 2, undefined, { onEvent: bus.onEvent }));
    await jest.advanceTimersByTimeAsync(40_000);
    expect(run.result()).toBe('unsettled');
    bus.emit(STATE_APPLY_FAILED_EVENT, EVENT.params);
    await jest.advanceTimersByTimeAsync(0);
    expect(run.result()).toMatchObject({ status: 'not_applied', errorCode: 'STATE_NOT_APPLIED' });
  });

  it('still pending at the bound: timeout at 45 s, not before', async () => {
    const run = track(awaitStateAppliedVerdict(engineJudgingAt(null), '1017', 2, undefined, { onEvent: events().onEvent }));
    await jest.advanceTimersByTimeAsync(44_000);
    expect(run.result()).toBe('unsettled');
    await jest.advanceTimersByTimeAsync(2_000);
    expect(run.result()).toEqual({ status: 'timeout' });
  });
});
