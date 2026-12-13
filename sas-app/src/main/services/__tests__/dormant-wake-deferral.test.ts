/**
 * S-164 — on-demand ops on a DORMANT plugin while the main transport plays: the engine refuses with
 * errorCode DEFERRED_UNTIL_STOP (a wake would stop the transport). The app says so calmly:
 *  - an editor request: a toast NAMING the plugin, and the chain asked to wake on stop (so the next
 *    request opens at once); it never pops open by itself later;
 *  - any other op: one generic toast (throttled), raised by the bridge itself;
 *  - the bridge passes the typed code through untouched.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';

import { EngineClient } from '../../../audio-engine/engine-client';
import {
  deferredEditorOpen,
  isDeferredUntilStop,
  noteDeferredOnDemand,
  setDeferredWakeNoticeForTests,
} from '../dormant-wake-deferral';

let clock = 1_000_000;
let toasts: Array<{ title: string; message: string }> = [];
beforeEach(() => {
  toasts = [];
  setDeferredWakeNoticeForTests({ now: () => clock, toast: (t) => toasts.push({ title: t.title, message: t.message }) });
});
afterEach(() => setDeferredWakeNoticeForTests(null));

describe('isDeferredUntilStop', () => {
  it('only the typed code on a failed result', () => {
    expect(isDeferredUntilStop({ ok: false, errorCode: 'DEFERRED_UNTIL_STOP' })).toBe(true);
    expect(isDeferredUntilStop({ ok: false, errorCode: 'ENGINE_BUSY_PLUGIN_LOADING' })).toBe(false);
    expect(isDeferredUntilStop({ ok: true })).toBe(false);
    expect(isDeferredUntilStop(undefined)).toBe(false);
  });
});

describe('an editor request', () => {
  it('a toast naming the plugin, and the chain asked to wake on stop', async () => {
    const asked: string[] = [];
    await deferredEditorOpen({ materializeChain: async (t: string) => (asked.push(t), { status: 'materializing', deferred: true }) }, '8800', 'Massive X');
    expect(toasts).toHaveLength(1);
    expect(toasts[0].title).toBe('Stop playback to open this plugin');
    expect(toasts[0].message).toContain('"Massive X"');
    expect(asked).toEqual(['8800']);
  });

  it('an engine without materializeChain: still the toast, no error', async () => {
    await expect(deferredEditorOpen({}, '8800', 'Kontakt 8')).resolves.toBeUndefined();
    expect(toasts).toHaveLength(1);
  });
});

describe('other ops', () => {
  it('one generic toast, throttled; never for an editor request (told by name at its call site)', async () => {
    await noteDeferredOnDemand('plugin.listParameters');
    await noteDeferredOnDemand('plugin.getPrograms');
    expect(toasts).toHaveLength(1);
    clock += 6000;
    await noteDeferredOnDemand('plugin.showEditor');
    expect(toasts).toHaveLength(1);
    await noteDeferredOnDemand('plugin.setCurrentProgram');
    expect(toasts).toHaveLength(2);
  });
});

describe('the bridge', () => {
  it('passes DEFERRED_UNTIL_STOP through and raises the generic notice', async () => {
    const eng = new EngineClient();
    (eng as unknown as { sendRequest: () => Promise<unknown> }).sendRequest = async () => ({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32000, message: 'Massive X is not loaded (dormant) while playing', data: { errorCode: 'DEFERRED_UNTIL_STOP' } },
    });
    const r = await (eng as unknown as { callMethod: (m: string, p: unknown) => Promise<{ ok: boolean; errorCode?: string }> }).callMethod(
      'plugin.listParameters',
      { trackId: '8800', pluginIndex: 0 }
    );
    expect(r).toMatchObject({ ok: false, errorCode: 'DEFERRED_UNTIL_STOP' });
    for (let i = 0; i < 20 && toasts.length === 0; i++) await new Promise((res) => setTimeout(res, 5));
    expect(toasts.map((t) => t.title)).toEqual(['A frozen plugin loads when playback stops']);
  });
});
