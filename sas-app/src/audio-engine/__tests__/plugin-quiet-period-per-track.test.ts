/**
 * S-157: the freeze's quiet-period wait is PER TRACK. A batch used to wait ~26 s per track
 * because every track's own freeze steps (its chain enable, its state restore) restarted ONE
 * global period (brostep: a 10-track scene took 5–8 minutes and looked stuck). Now a marking call
 * concerns the track it names; a project open (and a scene / track copy) concerns every track; bus
 * / monitor / arrangement FX concern none. Project saves keep the GLOBAL period (S-154: a save
 * captures every instance).
 */
import { describe, it, expect, afterEach } from '@jest/globals';

import type { BridgeResult } from '../bridge-interface';
import {
  markPluginInstancesChanged,
  quietPeriodRemainingMs,
  quietScopeOf,
  setQuietPeriodForTests,
  trackQuietRemainingMs,
  waitForTrackQuietPeriod,
} from '../plugin-quiet-period';
import { EngineClientCore } from '../engine-client-core';

let clock = 5_000_000;
const now = (): number => clock;
afterEach(() => setQuietPeriodForTests(null));

describe('the scope of a marking call', () => {
  it('the track it names; every track for a project open / copy; none for bus / monitor / arrangement FX', () => {
    expect(quietScopeOf('plugin.setRawState', { trackId: '1038', pluginIndex: 0, state: 'x' })).toEqual({ track: '1038' });
    expect(quietScopeOf('track.setSoundChainEnabled', { trackId: '1038', enabled: true })).toEqual({ track: '1038' });
    expect(quietScopeOf('track.setSoundChainEnabled', { trackId: '1038', enabled: false })).toBeNull();
    expect(quietScopeOf('track.materializeChain', { trackId: 1038 })).toEqual({ track: '1038' });
    expect(quietScopeOf('project.load', { filePath: '/p.sasproj' })).toEqual({ track: 'all' });
    expect(quietScopeOf('scene.duplicate', {})).toEqual({ track: 'all' });
    expect(quietScopeOf('panelBus.loadFx', { busId: 'b' })).toEqual({ track: null });
    expect(quietScopeOf('plugin.load', {})).toEqual({ track: 'all' }); // no trackId: every track, to be safe
    expect(quietScopeOf('plugin.getRawState', { trackId: '1038' })).toBeNull();
  });
});

describe('per-track periods', () => {
  it('a track whose own plugin was restored 5 s ago still waits (25 s); another track does not; saves wait globally', () => {
    setQuietPeriodForTests({ now });
    markPluginInstancesChanged('plugin.setRawState', { track: 'A' });
    clock += 5_000;
    expect(trackQuietRemainingMs('A')).toBe(25_000);
    expect(trackQuietRemainingMs('B')).toBe(0);
    expect(quietPeriodRemainingMs()).toBe(25_000); // the project save still waits
  });

  it('a project open holds every track; bus FX hold none (saves still wait)', () => {
    setQuietPeriodForTests({ now });
    markPluginInstancesChanged('project.load', { track: 'all' });
    expect(trackQuietRemainingMs('A')).toBe(30_000);
    expect(trackQuietRemainingMs('Z')).toBe(30_000);
    clock += 31_000;
    markPluginInstancesChanged('panelBus.loadFx', { track: null });
    expect(trackQuietRemainingMs('A')).toBe(0);
    expect(quietPeriodRemainingMs()).toBe(30_000);
  });

  it('waitForTrackQuietPeriod waits only for its own track', async () => {
    setQuietPeriodForTests({ now });
    const sleep = async (ms: number): Promise<void> => {
      clock += ms;
    };
    markPluginInstancesChanged('plugin.setRawState', { track: 'A' });
    const t0 = clock;
    expect(await waitForTrackQuietPeriod('B', { maxWaitMs: 45_000, sleep })).toBe('clear');
    expect(clock - t0).toBe(0);
    expect(await waitForTrackQuietPeriod('A', { maxWaitMs: 45_000, sleep })).toBe('clear');
    expect(clock - t0).toBeGreaterThanOrEqual(30_000);
  });

  it('the bridge marks the named track (not the others)', async () => {
    setQuietPeriodForTests({ now });
    class TestEngine extends EngineClientCore {
      call<T>(method: string, params?: Record<string, unknown>): Promise<BridgeResult<T>> {
        return this.callMethod<T>(method, params);
      }
    }
    const eng = new TestEngine();
    (eng as unknown as { sendRequestUnmarked: () => Promise<unknown> }).sendRequestUnmarked = async () => ({ jsonrpc: '2.0', id: 1, result: { success: true } });
    await eng.call('track.setSoundChainEnabled', { trackId: '7', enabled: true });
    expect(trackQuietRemainingMs('7')).toBe(30_000);
    expect(trackQuietRemainingMs('8')).toBe(0);
  });
});
