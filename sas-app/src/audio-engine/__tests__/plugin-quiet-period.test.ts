/**
 * S-154 (P0 stopgap) — the plugin quiet period: no project save for 30 s after the LAST engine call
 * that (re)creates a plugin instance or restores a plugin's state (a fresh Massive X reports its
 * INIT patch for seconds; a save then writes the init patch over the user's sound). The bridge
 * marks it on the ONE path every engine call takes (sendRequest).
 */
import { describe, it, expect, afterEach } from '@jest/globals';

import type { BridgeResult } from '../bridge-interface';
import {
  markPluginInstancesChanged,
  marksQuietPeriod,
  quietPeriodRemainingMs,
  resetQuietPeriodForTests,
  setQuietPeriodForTests,
  waitForQuietPeriod,
} from '../plugin-quiet-period';
import { EngineClientCore } from '../engine-client-core';

let clock = 1_000_000;
const now = (): number => clock;

afterEach(() => {
  setQuietPeriodForTests(null);
});

describe('which engine calls open the quiet period', () => {
  it('instance (re)creation and state restores do; reads and mix moves do not', () => {
    for (const m of ['project.load', 'project.new', 'plugin.load', 'plugin.loadBuiltIn', 'plugin.setState', 'plugin.setRawState', 'track.materializeChain', 'track.copyToScene', 'scene.duplicate', 'deck.cloneScene', 'panelBus.loadFx', 'panelBus.setFxState', 'masterMonitor.loadFx', 'masterMonitor.setFxState', 'arrangement.build', 'arrangement.setBusFxState']) {
      expect([m, marksQuietPeriod(m, {})]).toEqual([m, true]);
    }
    for (const m of ['plugin.getState', 'plugin.getRawState', 'plugin.list', 'track.setVolume', 'deck.play', 'project.save', 'plugin.setParameter']) {
      expect([m, marksQuietPeriod(m, {})]).toEqual([m, false]);
    }
  });

  it('a chain turned ON counts (an unfreeze wakes it); turned off does not', () => {
    expect(marksQuietPeriod('track.setSoundChainEnabled', { trackId: 't', enabled: true })).toBe(true);
    expect(marksQuietPeriod('track.setSoundChainEnabled', { trackId: 't', enabled: false })).toBe(false);
  });
});

describe('the period — 30 s from the LAST event', () => {
  it('opens for 30 s, and a later event extends it from that event', () => {
    setQuietPeriodForTests({ now });
    expect(quietPeriodRemainingMs()).toBe(0);
    markPluginInstancesChanged('project.load');
    expect(quietPeriodRemainingMs()).toBe(30_000);
    clock += 10_000;
    expect(quietPeriodRemainingMs()).toBe(20_000);
    markPluginInstancesChanged('plugin.load');
    expect(quietPeriodRemainingMs()).toBe(30_000);
    clock += 30_000;
    expect(quietPeriodRemainingMs()).toBe(0);
  });

  it('waitForQuietPeriod: clear at once when quiet (no notice); waits it out — even when it is extended meanwhile', async () => {
    setQuietPeriodForTests({ now });
    const notices: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      clock += ms;
    };
    expect(await waitForQuietPeriod({ maxWaitMs: 45_000, sleep, notify: (r) => notices.push(r) })).toBe('clear');
    expect(notices).toEqual([]);

    markPluginInstancesChanged('project.load');
    let extended = false;
    const sleepAndExtend = async (ms: number): Promise<void> => {
      clock += ms;
      if (!extended && quietPeriodRemainingMs() < 15_000) {
        extended = true;
        markPluginInstancesChanged('plugin.setRawState'); // an unfreeze mid-wait
      }
    };
    const t0 = clock;
    expect(await waitForQuietPeriod({ maxWaitMs: 120_000, sleep: sleepAndExtend, notify: (r) => notices.push(r) })).toBe('clear');
    expect(notices).toEqual([30_000]); // told once
    expect(clock - t0).toBeGreaterThanOrEqual(45_000); // the extension was honoured
  });

  it('bounded: an endless stream of loads cannot hold a quit forever', async () => {
    setQuietPeriodForTests({ now });
    const sleep = async (ms: number): Promise<void> => {
      clock += ms;
      markPluginInstancesChanged('plugin.setState'); // a preset browse that never stops
    };
    markPluginInstancesChanged('plugin.setState');
    const t0 = clock;
    expect(await waitForQuietPeriod({ maxWaitMs: 45_000, sleep })).toBe('timeout');
    expect(clock - t0).toBeLessThanOrEqual(46_000);
  });
});

describe('the bridge marks it on every engine call that (re)creates or restores', () => {
  class TestEngine extends EngineClientCore {
    call<T>(method: string, params?: Record<string, unknown>): Promise<BridgeResult<T>> {
      return this.callMethod<T>(method, params);
    }
    callWithTimeout<T>(method: string, params?: Record<string, unknown>): Promise<BridgeResult<T>> {
      return this.callMethodWithTimeout<T>(method, params, 1000);
    }
  }
  const stub = (eng: TestEngine, seen: number[]): void => {
    // The socket-backed half; the marking half (sendRequest) stays real.
    (eng as unknown as { sendRequestUnmarked: () => Promise<unknown> }).sendRequestUnmarked = async () => {
      seen.push(quietPeriodRemainingMs()); // marked before it is sent
      return { jsonrpc: '2.0', id: 1, result: { success: true } };
    };
  };

  it('a state restore and a project load open it (via callMethod and callMethodWithTimeout); a read does not', async () => {
    setQuietPeriodForTests({ now });
    const eng = new TestEngine();
    const seen: number[] = [];
    stub(eng, seen);
    await eng.call('plugin.getRawState', { trackId: 't', pluginIndex: 0 });
    expect(quietPeriodRemainingMs()).toBe(0);
    await eng.call('plugin.setRawState', { trackId: 't', pluginIndex: 0, state: 'x' });
    expect(seen[1]).toBe(30_000);
    expect(quietPeriodRemainingMs()).toBe(30_000);
    resetQuietPeriodForTests();
    await eng.callWithTimeout('project.load', { filePath: '/p.sasproj' });
    expect(quietPeriodRemainingMs()).toBe(30_000);
    resetQuietPeriodForTests();
    await eng.call('track.setSoundChainEnabled', { trackId: 't', enabled: false });
    expect(quietPeriodRemainingMs()).toBe(0);
  });

  it('a long load counts from its END (marked again when it is answered)', async () => {
    setQuietPeriodForTests({ now });
    const eng = new TestEngine();
    (eng as unknown as { sendRequestUnmarked: () => Promise<unknown> }).sendRequestUnmarked = async () => {
      clock += 20_000; // a 20 s plugin load
      return { jsonrpc: '2.0', id: 1, result: 0 };
    };
    await eng.call('plugin.load', { trackId: 't', pluginId: 'Massive X' });
    expect(quietPeriodRemainingMs()).toBe(30_000);
  });
});
