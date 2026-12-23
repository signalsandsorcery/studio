import { capabilitiesFromMethods } from '../engine-capabilities';

/** What the engine sent on 22 December 2026, cut to the methods this flag reads: the effects are early in both lists. */
const MONITOR = ['masterMonitor.getStatus', 'masterMonitor.loadFx'];
const flag = (methods: string[], early: string[]) => capabilitiesFromMethods({ methods, early })!.flags.masterMonitor;

describe('the output\'s effects', () => {
  it('are offered when a plugin host runs, although the engine marks them early', () => {
    expect(flag([...MONITOR, 'plugin.scan'], MONITOR)).toBe(true);
  });
  it('are not offered without a plugin host, or by an engine that lacks them', () => {
    expect(flag([...MONITOR, 'plugin.scan'], [...MONITOR, 'plugin.scan'])).toBe(false);
    expect(flag(['masterMonitor.getStatus', 'plugin.scan'], [])).toBe(false);
  });
});
