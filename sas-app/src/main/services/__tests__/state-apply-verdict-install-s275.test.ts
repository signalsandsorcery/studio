/**
 * @jest-environment node
 *
 * S-277 — the same host verdict against the replies of the INSTALLED S-275 engine (sas-engine's
 * install-s275 captures, verbatim: fixtures/s275-install/). They differ from the round-2 captures in
 * ways the host must not depend on: a sandboxed FX (TDR Nova) in slot 0 rather than an instrument in
 * slot 2, the event in its JSON-RPC envelope ("event.pluginStateApplyFailed"), a "digest"-basis verify,
 * and the engine's full ~20 s wait. The next field drift between the shipped engine and the app fails here.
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

const fx = <T>(name: string): T => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 's275-install', name), 'utf8')) as T;
const EVENT = fx<{ jsonrpc: string; method: string; params: Record<string, unknown> }>('event.pluginStateApplyFailed.json');
const NOT_APPLIED = fx<PluginStateDigests>('plugin.getStateDigests-notApplied.json');
const VERIFIED = fx<PluginStateDigests>('plugin.getStateDigests-verified.json');
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const ok = (data: PluginStateDigests): BridgeResult<PluginStateDigests> => ({ ok: true, data });

/** Track 1017's TDR Nova (slot 0, sandboxed) in a digests reply. */
function novaOf(d: PluginStateDigests): PluginStateDigest {
  const track = d.tracks[0];
  if (!('plugins' in track)) throw new Error('the capture has no plugins');
  return track.plugins[0];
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

describe('the installed engine’s digests', () => {
  it('verified (basis "digest") → verified; the built-ins beside it (Level Meter, Volume & Pan) → unsupported', async () => {
    expect(await awaitStateAppliedVerdict(engineAnswering(ok(VERIFIED)), '1017', 0, 5_000, { pollMs: 5 })).toEqual({ status: 'verified' });
    expect(await awaitStateAppliedVerdict(engineAnswering(ok(VERIFIED)), '1017', 1, 5_000, { pollMs: 5 })).toEqual({ status: 'unsupported' });
    expect(await awaitStateAppliedVerdict(engineAnswering(ok(VERIFIED)), '1017', 2, 5_000, { pollMs: 5 })).toEqual({ status: 'unsupported' });
  });

  it('notApplied → not_applied with the sizes from applyVerdict (never the host blob’s `bytes`)', async () => {
    const expected = { status: 'not_applied', errorCode: 'STATE_NOT_APPLIED', appliedBytes: 307200, liveBytes: 4891 };
    expect(await awaitStateAppliedVerdict(engineAnswering(ok(NOT_APPLIED)), '1017', 0, 5_000, { pollMs: 5 })).toEqual(expected);
    expect(verdictOfDigest(novaOf(NOT_APPLIED))).toEqual(expected);
    expect(verdictOfDigest(novaOf(VERIFIED))).toEqual({ status: 'verified' });
  });
});

describe('the installed engine’s event', () => {
  it('the envelope carries event.<name>; the params parse: track 1017, slot 0, TDR Nova, 307200 B given, 4891 B held', () => {
    expect(EVENT.method).toBe(`event.${STATE_APPLY_FAILED_EVENT}`);
    expect(parseStateApplyFailed(EVENT.params)).toEqual({
      trackId: '1017',
      pluginId: '1020',
      pluginIndex: 0,
      name: 'TDR Nova',
      appliedBytes: 307200,
      liveBytes: 4891,
      waitedMs: expect.any(Number), // the engine's own wait (~20 s here): a timing, never pinned
    });
  });

  it('while the digests still say pending, the event decides at once', async () => {
    const listeners = new Set<EngineEventListener>();
    const onEvent = (l: EngineEventListener): (() => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    };
    const stillPending = clone(NOT_APPLIED);
    novaOf(stillPending).applyVerified = 'pending';
    const verdictBlock = novaOf(stillPending).applyVerdict;
    if (verdictBlock) verdictBlock.state = 'pending';
    const e = engineAnswering(ok(stillPending));
    const verdict = awaitStateAppliedVerdict(e, '1017', 0, 5_000, { pollMs: 1_000, onEvent });
    await new Promise((r) => setTimeout(r, 20));
    for (const l of [...listeners]) l({ eventName: STATE_APPLY_FAILED_EVENT, params: EVENT.params });
    await expect(verdict).resolves.toEqual({ status: 'not_applied', errorCode: 'STATE_NOT_APPLIED', appliedBytes: 307200, liveBytes: 4891 });
    expect(e.calls).toBe(1);
  });
});
