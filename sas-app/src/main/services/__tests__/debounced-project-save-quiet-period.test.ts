/**
 * S-154 (P0 stopgap): project saves stay out of the plugin quiet period — 30 s after the last
 * plugin instance (re)creation, a plugin (Massive X) may still report its INIT patch, and a save
 * would write that over the user's sound.
 *   - an auto-save requested inside it is DEFERRED to its end: coalesced, never dropped;
 *   - a flush (quit, switch, close, new project, export) WAITS for it, bounded.
 * Jest fake timers drive both the debounce and the period's clock (Date.now).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

import type { EngineClient } from '../../../audio-engine/engine-client';
import { markPluginInstancesChanged, setQuietPeriodForTests } from '../../../audio-engine/plugin-quiet-period';
import { __resetDebouncedProjectSaveForTesting, flushPendingProjectSave, flushProjectSaveForQuit, scheduleProjectSave } from '../debounced-project-save';
import { __resetEngineSaveGuardForTesting } from '../engine-save-guard';

function makeEngine(): { projectSave: jest.Mock } {
  return { projectSave: jest.fn(() => Promise.resolve({ ok: true })) as unknown as jest.Mock };
}
const asEngine = (e: { projectSave: jest.Mock }): EngineClient => e as unknown as EngineClient;

describe('S-154: saves vs the plugin quiet period', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    __resetDebouncedProjectSaveForTesting();
    __resetEngineSaveGuardForTesting();
    setQuietPeriodForTests({ now: () => Date.now() });
  });
  afterEach(() => {
    __resetDebouncedProjectSaveForTesting();
    __resetEngineSaveGuardForTesting();
    setQuietPeriodForTests(null);
    jest.useRealTimers();
  });

  it('an auto-save right after a project open waits out the 30 s — then runs ONCE (coalesced)', async () => {
    const engine = makeEngine();
    markPluginInstancesChanged('project.load');
    scheduleProjectSave(asEngine(engine)); // the post-reload save
    await jest.advanceTimersByTimeAsync(5_000);
    scheduleProjectSave(asEngine(engine)); // a mute click
    await jest.advanceTimersByTimeAsync(20_000);
    expect(engine.projectSave).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(6_000);
    expect(engine.projectSave).toHaveBeenCalledTimes(1);
  });

  it('measured from the LAST event: an unfreeze mid-wait pushes the save out again', async () => {
    const engine = makeEngine();
    markPluginInstancesChanged('project.load');
    scheduleProjectSave(asEngine(engine));
    await jest.advanceTimersByTimeAsync(20_000);
    markPluginInstancesChanged('plugin.setRawState'); // an unfreeze restores the chain
    await jest.advanceTimersByTimeAsync(15_000); // 35 s after the open, 15 s after the unfreeze
    expect(engine.projectSave).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(16_000);
    expect(engine.projectSave).toHaveBeenCalledTimes(1);
  });

  it('outside the period: the debounced save is as before (500 ms)', async () => {
    const engine = makeEngine();
    scheduleProjectSave(asEngine(engine));
    await jest.advanceTimersByTimeAsync(600);
    expect(engine.projectSave).toHaveBeenCalledTimes(1);
  });

  it('a quit / switch flush inside the period WAITS for its end, then saves', async () => {
    const engine = makeEngine();
    scheduleProjectSave(asEngine(engine));
    markPluginInstancesChanged('project.load');
    let flushed = false;
    const flushing = flushPendingProjectSave().then(() => {
      flushed = true;
    });
    await jest.advanceTimersByTimeAsync(10_000);
    expect(flushed).toBe(false);
    expect(engine.projectSave).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(21_000);
    await flushing;
    expect(engine.projectSave).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no project and no save asked for: it does not wait', false, false, 0],
    ['an open project: it waits', true, false, 30_000],
    ['a save asked for with no project: it waits and saves', false, true, 30_000],
  ])('a quit inside the period with %s', async (_name, open, asked, waits) => {
    const engine = makeEngine();
    if (asked) scheduleProjectSave(asEngine(engine));
    markPluginInstancesChanged('plugin.load');
    let flushed = false;
    const flushing = flushProjectSaveForQuit(() => open).then(() => { flushed = true; });
    await jest.advanceTimersByTimeAsync(0);
    expect(flushed).toBe(waits === 0);
    await jest.advanceTimersByTimeAsync(Math.max(0, waits - 2_000));
    expect(flushed).toBe(waits === 0);
    await jest.advanceTimersByTimeAsync(3_000);
    await flushing;
    expect(engine.projectSave).toHaveBeenCalledTimes(asked ? 1 : 0);
  });

  it('a flush is bounded: loads that never stop cannot hold a quit forever (it saves anyway)', async () => {
    const engine = makeEngine();
    scheduleProjectSave(asEngine(engine));
    markPluginInstancesChanged('plugin.setState');
    const keepLoading = setInterval(() => markPluginInstancesChanged('plugin.setState'), 1_000);
    let flushed = false;
    const flushing = flushPendingProjectSave().then(() => {
      flushed = true;
    });
    await jest.advanceTimersByTimeAsync(44_000);
    expect(flushed).toBe(false);
    await jest.advanceTimersByTimeAsync(2_000);
    await flushing;
    clearInterval(keepLoading);
    expect(engine.projectSave).toHaveBeenCalledTimes(1);
  });
});
