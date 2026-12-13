/**
 * @jest-environment node
 *
 * S-277 — the host side of `awaitStateApplied` against the engine's REAL replies (sas-engine's
 * untruncated S-275 captures: fixtures/s275/): the `pluginStateApplyFailed` event, and
 * plugin.getStateDigests with a sandboxed Rift (track 1017, slot 2) verified / not applied. The rule
 * after the S-262 shape mismatch: the next field drift fails here.
 */
import * as fs from 'fs';
import * as path from 'path';

import type { BridgeResult, PluginStateDigest, PluginStateDigests } from '../../../audio-engine/bridge-interface';
import {
  awaitStateAppliedVerdict,
  parseStateApplyFailed,
  STATE_APPLY_FAILED_EVENT,
  verdictOfDigest,
  type EngineEventListener,
  type StateApplyEngine,
} from '../state-apply-verdict';

const fx = <T>(name: string): T => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 's275', name), 'utf8')) as T;
const EVENT = fx<{ event: string; params: Record<string, unknown> }>('s275-event-pluginStateApplyFailed.json');
const NOT_APPLIED = fx<PluginStateDigests>('s275-getStateDigests-notApplied.json');
const VERIFIED = fx<PluginStateDigests>('s275-getStateDigests-verified.json');
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Track 1017's Rift (slot 2) in a digests reply. */
function riftOf(d: PluginStateDigests): PluginStateDigest {
  const track = d.tracks[0];
  if (!('plugins' in track)) throw new Error('the capture has no plugins');
  return track.plugins[2];
}

/** The captured digests with the Rift slot still deciding. */
function pending(): PluginStateDigests {
  const d = clone(NOT_APPLIED);
  const rift = riftOf(d);
  rift.applyVerified = 'pending';
  if (rift.applyVerdict) rift.applyVerdict.state = 'pending';
  return d;
}

function engineAnswering(...answers: Array<BridgeResult<PluginStateDigests>>): StateApplyEngine & { calls: number } {
  const e = {
    calls: 0,
    getPluginStateDigests: async (): Promise<BridgeResult<PluginStateDigests>> => {
      const a = answers[Math.min(e.calls, answers.length - 1)];
      e.calls += 1;
      return a;
    },
  };
  return e;
}
const ok = (data: PluginStateDigests): BridgeResult<PluginStateDigests> => ({ ok: true, data });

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

describe('the captured digests', () => {
  it('verified → verified', async () => {
    expect(await awaitStateAppliedVerdict(engineAnswering(ok(VERIFIED)), '1017', 2, 5_000, { pollMs: 5 })).toEqual({ status: 'verified' });
  });

  it('notApplied → not_applied, with the sizes from applyVerdict', async () => {
    expect(await awaitStateAppliedVerdict(engineAnswering(ok(NOT_APPLIED)), '1017', 2, 5_000, { pollMs: 5 })).toEqual({
      status: 'not_applied',
      errorCode: 'STATE_NOT_APPLIED',
      appliedBytes: 307200,
      liveBytes: 12229,
    });
  });

  it('a built-in plugin carries no verdict (the Sampler, slot 0) → unsupported; no host apply yet (null) → unsupported', async () => {
    expect(await awaitStateAppliedVerdict(engineAnswering(ok(VERIFIED)), '1017', 0, 5_000, { pollMs: 5 })).toEqual({ status: 'unsupported' });
    const none = clone(VERIFIED);
    riftOf(none).applyVerified = null;
    expect(await awaitStateAppliedVerdict(engineAnswering(ok(none)), '1017', 2, 5_000, { pollMs: 5 })).toEqual({ status: 'unsupported' });
  });

  it('pending until a later read decides; pending to the bound → timeout', async () => {
    const e = engineAnswering(ok(pending()), ok(pending()), ok(VERIFIED));
    expect(await awaitStateAppliedVerdict(e, '1017', 2, 5_000, { pollMs: 5 })).toEqual({ status: 'verified' });
    expect(e.calls).toBe(3);
    expect(await awaitStateAppliedVerdict(engineAnswering(ok(pending())), '1017', 2, 60, { pollMs: 10 })).toEqual({ status: 'timeout' });
  });

  it('an engine without the digests, or a track / slot that is not there → unsupported (never rejects)', async () => {
    expect(await awaitStateAppliedVerdict(engineAnswering({ ok: false, error: 'Method not found: plugin.getStateDigests' }), '1017', 2, 5_000, { pollMs: 5 })).toEqual({ status: 'unsupported' });
    expect(await awaitStateAppliedVerdict(engineAnswering(ok(VERIFIED)), '1017', 9, 5_000, { pollMs: 5 })).toEqual({ status: 'unsupported' });
    expect(await awaitStateAppliedVerdict(engineAnswering(ok(VERIFIED)), '9999', 2, 5_000, { pollMs: 5 })).toEqual({ status: 'unsupported' });
    const throwing: StateApplyEngine = { getPluginStateDigests: async () => { throw new Error('socket closed'); } };
    expect(await awaitStateAppliedVerdict(throwing, '1017', 2, 40, { pollMs: 10 })).toEqual({ status: 'timeout' }); // unreadable: kept trying to the bound
  });

  it('verdictOfDigest reads exactly the captured fields', () => {
    expect(verdictOfDigest(riftOf(VERIFIED))).toEqual({ status: 'verified' });
    expect(verdictOfDigest(riftOf(NOT_APPLIED))).toEqual({ status: 'not_applied', errorCode: 'STATE_NOT_APPLIED', appliedBytes: 307200, liveBytes: 12229 });
  });
});

describe('the captured event — first, ahead of the poll', () => {
  it('parses: track 1017, slot 2, Rift, 307200 B given, 12229 B held', () => {
    expect(EVENT.event).toBe(STATE_APPLY_FAILED_EVENT);
    expect(parseStateApplyFailed(EVENT.params)).toEqual({
      trackId: '1017',
      pluginId: '1022',
      pluginIndex: 2,
      name: 'Rift',
      appliedBytes: 307200,
      liveBytes: 12229,
      waitedMs: expect.any(Number), // a timing: it varies between captures (round 2 re-captured it)
    });
  });

  it('while the digests still say pending, the event decides at once: not_applied', async () => {
    const bus = events();
    const e = engineAnswering(ok(pending()));
    const verdict = awaitStateAppliedVerdict(e, '1017', 2, 5_000, { pollMs: 1_000, onEvent: bus.onEvent });
    await new Promise((r) => setTimeout(r, 20)); // the first read: pending
    bus.emit(EVENT.event, EVENT.params);
    await expect(verdict).resolves.toEqual({ status: 'not_applied', errorCode: 'STATE_NOT_APPLIED', appliedBytes: 307200, liveBytes: 12229 });
    expect(e.calls).toBe(1); // woken by the event, not by the 1 s poll
  });

  it("another track's or slot's event is not this verdict", async () => {
    const bus = events();
    const verdict = awaitStateAppliedVerdict(engineAnswering(ok(pending())), '1017', 2, 80, { pollMs: 10, onEvent: bus.onEvent });
    bus.emit(EVENT.event, { ...EVENT.params, trackId: '2000' });
    bus.emit(EVENT.event, { ...EVENT.params, pluginIndex: 5 });
    await expect(verdict).resolves.toEqual({ status: 'timeout' });
  });
});
