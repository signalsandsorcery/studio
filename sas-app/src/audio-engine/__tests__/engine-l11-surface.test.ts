/**
 * S-161 (engine L1.1) — the bridge surface:
 *  - `trackChainMaterialized` (a chain's plugins woke AFTER the reply, one per message-loop task)
 *    restarts that track's plugin quiet period and the project-save period: those instances were
 *    just created and restored;
 *  - `plugin.setWarm`'s counts (`warmBlocks`, `warmPeak`, `childBlocks`, `childPeak`) come through;
 *    an engine that sends none gives none;
 *  - `track.setSoundChainEnabled`'s `materializing` comes through as the engine sent it.
 */
import { describe, it, expect, afterEach } from '@jest/globals';

import { quietPeriodRemainingMs, quietPeriodReason, setQuietPeriodForTests, trackQuietRemainingMs } from '../plugin-quiet-period';
import { EngineClient } from '../engine-client';

const clock = 7_000_000;
afterEach(() => setQuietPeriodForTests(null));

type Reply = { ok: boolean; data?: unknown; error?: string; errorCode?: string };
function engineReplying(reply: (method: string, params: unknown) => Reply): EngineClient {
  const eng = new EngineClient();
  (eng as unknown as { callMethod: (m: string, p: unknown) => Promise<Reply> }).callMethod = async (m: string, p: unknown) => reply(m, p);
  return eng;
}
const feed = (eng: EngineClient, message: unknown): void =>
  (eng as unknown as { handleData(b: Buffer): void }).handleData(Buffer.from(`${JSON.stringify(message)}\n`));

describe('trackChainMaterialized marks the quiet period', () => {
  it("the woken track's period (and the save period) start again; other tracks are untouched", () => {
    setQuietPeriodForTests({ now: () => clock });
    const eng = new EngineClient();
    feed(eng, { jsonrpc: '2.0', method: 'event.trackChainMaterialized', params: { trackId: '8800', sasTrackId: 'u-1', plugins: 2, reason: 'prefetch' } });
    expect(trackQuietRemainingMs('8800')).toBe(30_000);
    expect(trackQuietRemainingMs('8701')).toBe(0);
    expect(quietPeriodRemainingMs()).toBe(30_000);
    expect(quietPeriodReason()).toBe('trackChainMaterialized');
  });

  it('other events mark nothing', () => {
    setQuietPeriodForTests({ now: () => clock });
    feed(new EngineClient(), { jsonrpc: '2.0', method: 'event.trackStateChanged', params: { trackId: '8800' } });
    expect(quietPeriodRemainingMs()).toBe(0);
  });
});

describe('plugin.setWarm counts', () => {
  it('pass through on warm and on clear', async () => {
    const eng = engineReplying(() => ({ ok: true, data: { success: true, warm: true, warmBlocks: 462, warmPeak: 0.12, childBlocks: 465, childPeak: 0.13 } }));
    expect(await eng.setPluginWarm('8800', 0, true)).toEqual({ status: 'warm', stats: { warmBlocks: 462, warmPeak: 0.12, childBlocks: 465, childPeak: 0.13 } });
    const cleared = await engineReplying(() => ({ ok: true, data: { success: true, warm: false, warmBlocks: 10, warmPeak: 0, childBlocks: -1 } })).setPluginWarm('8800', 0, false);
    expect(cleared).toEqual({ status: 'cleared', stats: { warmBlocks: 10, warmPeak: 0, childBlocks: -1, childPeak: 0 } });
  });

  it('an engine without them (L1.1 before the counts): no stats; a refusal keeps its reason', async () => {
    expect(await engineReplying(() => ({ ok: true, data: { warm: true } })).setPluginWarm('8800', 0, true)).toEqual({ status: 'warm' });
    expect(await engineReplying(() => ({ ok: true, data: { warm: false, reason: 'not found' } })).setPluginWarm('8800', 9, true)).toEqual({
      status: 'not-warm',
      reason: 'not found',
    });
  });
});

describe('track.setSoundChainEnabled', () => {
  it("carries the engine's materializing count", async () => {
    const eng = engineReplying(() => ({ ok: true, data: { success: true, toggled: 2, materializing: 2 } }));
    const r = await eng.setTrackSoundChainEnabled('8800', true);
    expect(r.ok && r.data?.materializing).toBe(2);
  });
});
