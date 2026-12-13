/**
 * S-157 follow-up: the freeze-wait log line names THIS track's reason — the call that set its own
 * period, or an every-track one (a project open) when that ends later — never another track's call
 * that merely happened last.
 */
import { describe, it, expect, afterEach } from '@jest/globals';

import { markPluginInstancesChanged, quietPeriodReason, setQuietPeriodForTests, trackQuietReason } from '../plugin-quiet-period';

let clock = 9_000_000;
const now = (): number => clock;
afterEach(() => setQuietPeriodForTests(null));

describe('trackQuietReason', () => {
  it("names the track's own call, not another track's later one (the global reason does)", () => {
    setQuietPeriodForTests({ now });
    markPluginInstancesChanged('plugin.setRawState', { track: 'A' });
    clock += 1_000;
    markPluginInstancesChanged('track.setSoundChainEnabled', { track: 'B' });
    expect(trackQuietReason('A')).toBe('plugin.setRawState');
    expect(trackQuietReason('B')).toBe('track.setSoundChainEnabled');
    expect(quietPeriodReason()).toBe('track.setSoundChainEnabled');
  });

  it('an every-track call that ends later wins; an earlier one does not; bus FX never count', () => {
    setQuietPeriodForTests({ now });
    markPluginInstancesChanged('plugin.setRawState', { track: 'A' });
    clock += 1_000;
    markPluginInstancesChanged('project.load', { track: 'all' });
    expect(trackQuietReason('A')).toBe('project.load');
    expect(trackQuietReason('Z')).toBe('project.load');
    clock += 1_000;
    markPluginInstancesChanged('plugin.load', { track: 'A' });
    markPluginInstancesChanged('panelBus.loadFx', { track: null });
    expect(trackQuietReason('A')).toBe('plugin.load');
    expect(trackQuietReason('Z')).toBe('project.load');
  });
});
