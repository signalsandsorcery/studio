/**
 * @jest-environment node
 *
 * S-533 (core ADR 0005 amendment S-533): the engine core's plugin host on the app side. Each down reason has its words
 * and its restart verdict (a reason this app does not know reads in crashLoop's words with the core's own
 * restartHelps); the core's event becomes `plugin-host:changed` and the cached line; `plugin.getHostState` is
 * feature-detected (METHOD_NOT_FOUND: available false); each refusal of `plugin.restartHost` is told in its own words;
 * and the two tools answer in their envelopes.
 */
const mockToasts: Array<{ title: string; message?: string }> = [];
jest.mock('../../toast-helper', () => ({ showToast: (t: { title: string; message?: string }) => { mockToasts.push(t); } }));
const mockProject = { decks: [{ scenes: [{ tracks: [{ name: 'Lead', chain: [{ id: 'one' }] }] }] }] };
jest.mock('../core-document-runtime', () => ({ activeCoreDocument: () => ({ doc: { project: mockProject } }) }));

import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import type { CorePluginHostState } from '../../../audio-engine/engine-mixins/plugin';
import {
  _resetCorePluginHostForTests,
  _setCorePluginHostEngineForTests,
  currentPluginHostView,
  getCorePluginHostStatus,
  parsePluginHostState,
  relayCorePluginHostEvent,
  restartCorePluginHost,
  trackSoundNotice,
  restartPluginHostForUser,
  clearCorePluginHostView,
  viewOf,
  type CorePluginHostEngine,
} from '../core-plugin-host';
import { DomainEventBus } from '../domain-event-bus';
import { pluginHostRestart, pluginHostStatus } from '../../tools/plugin-host-tools';

const down = (reason: string, restartHelps: boolean): CorePluginHostState => ({ state: 'down', reason, pid: null, attempts: 3, restartHelps });

function fake(get: BridgeResult<CorePluginHostState>, restart?: BridgeResult<{ ok: boolean; state: CorePluginHostState }>): {
  engine: CorePluginHostEngine;
  forces: boolean[];
} {
  const forces: boolean[] = [];
  return {
    forces,
    engine: {
      pluginGetHostState: async () => get,
      pluginRestartHost: async (force) => {
        forces.push(force);
        return restart ?? { ok: false, error: 'no' };
      },
    },
  };
}

afterEach(() => {
  _setCorePluginHostEngineForTests(null);
  _resetCorePluginHostForTests();
  mockToasts.length = 0;
});

describe('core plugin host words (S-533)', () => {
  it('names each down reason and says what helps; only crashLoop offers a restart', () => {
    const crash = viewOf(down('crashLoop', true));
    expect([crash.severity, crash.title, crash.restartHelps]).toEqual(['error', 'Plugins stopped', true]);
    expect(crash.message).toMatch(/Restart it/);
    for (const r of ['incompatible', 'pairMismatch', 'usage']) {
      const v = viewOf(down(r, false));
      expect(v.severity).toBe('error');
      expect(v.title).toBe('Plugins are offline');
      expect(v.restartHelps).toBe(false);
      expect(v.message).not.toMatch(/Restart it/);
    }
    expect(viewOf(down('pairMismatch', false)).message).toMatch(/Reinstall/);
    expect(viewOf(down('incompatible', false)).message).toMatch(/Update or reinstall/);
    expect(viewOf(down('usage', false)).message).toMatch(/report it/);
  });

  it("reads a reason it does not know in crashLoop's words with the core's own restartHelps", () => {
    const v = viewOf(down('somethingNew', false));
    expect(v.title).toBe('Plugins stopped');
    expect(v.restartHelps).toBe(false);
    expect(v.message).not.toMatch(/Restart it/);
  });

  it('shows nothing while up or starting, a warning while restarting', () => {
    expect(viewOf({ state: 'up', reason: null, pid: 42, attempts: 0, restartHelps: true }).message).toBeNull();
    expect(viewOf({ state: 'starting', reason: null, pid: null, attempts: 0, restartHelps: true }).message).toBeNull();
    expect(viewOf({ state: 'backoff', reason: null, pid: null, attempts: 1, restartHelps: true }).severity).toBe('warning');
  });

  it('parses only a snapshot with a known state', () => {
    expect(parsePluginHostState({ state: 'down', reason: 'usage', pid: null, attempts: 0, restartHelps: false })?.reason).toBe('usage');
    expect(parsePluginHostState({ state: 'exploded' })).toBeNull();
    expect(parsePluginHostState(undefined)).toBeNull();
  });
});

describe('core plugin host relay and reads (S-533)', () => {
  it("turns the core's event into plugin-host:changed and the cached line", async () => {
    const got: unknown[] = [];
    const off = DomainEventBus.getInstance().subscribe('plugin-host:changed', (e) => {
      got.push(e.payload);
    });
    await relayCorePluginHostEvent({ state: 'down', reason: 'crashLoop', pid: null, attempts: 3, restartHelps: true });
    await relayCorePluginHostEvent({ state: 'nonsense' });
    off();
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ state: 'down', reason: 'crashLoop', restartHelps: true, title: 'Plugins stopped' });
    expect(currentPluginHostView()?.state).toBe('down');
  });

  it('reads available:false on an engine without plugin.getHostState', async () => {
    const f = fake({ ok: false, errorCode: 'METHOD_NOT_FOUND', error: 'unknown method' });
    _setCorePluginHostEngineForTests(async () => f.engine);
    const v = await getCorePluginHostStatus();
    expect(v.available).toBe(false);
    expect(v.message).toBeNull();
  });

  it('reads the state and caches it', async () => {
    const f = fake({ ok: true, data: down('pairMismatch', false) });
    _setCorePluginHostEngineForTests(async () => f.engine);
    const v = await getCorePluginHostStatus();
    expect([v.available, v.state, v.reason, v.restartHelps]).toEqual([true, 'down', 'pairMismatch', false]);
    expect(currentPluginHostView()).toEqual(v);
  });

  it('tells each refusal of a restart in its own words, and passes force through', async () => {
    const cases: Array<[string, string]> = [
      ['PLUGIN_HOST_RUNNING', 'running'],
      ['NO_PLUGIN_HOST', 'no_host'],
      ['METHOD_NOT_FOUND', 'unsupported'],
      ['ENGINE_BUSY', 'busy'],
      ['SOMETHING_ELSE', 'failed'],
    ];
    for (const [code, reason] of cases) {
      const f = fake({ ok: true, data: down('crashLoop', true) }, { ok: false, errorCode: code, error: code });
      _setCorePluginHostEngineForTests(async () => f.engine);
      const r = await restartCorePluginHost(code === 'PLUGIN_HOST_RUNNING');
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe(reason);
    }
    const f = fake(
      { ok: true, data: down('crashLoop', true) },
      { ok: true, data: { ok: true, state: { state: 'starting', reason: null, pid: null, attempts: 3, restartHelps: true } } }
    );
    _setCorePluginHostEngineForTests(async () => f.engine);
    const r = await restartCorePluginHost(true);
    expect(f.forces).toEqual([true]);
    expect(r.ok && r.view.state).toBe('starting');
  });
});

describe('plugin host tools (S-533)', () => {
  it('plugin_host_status answers the state and its words', async () => {
    const f = fake({ ok: true, data: down('crashLoop', true) });
    _setCorePluginHostEngineForTests(async () => f.engine);
    const r = await pluginHostStatus.handler({});
    expect(r.success).toBe(true);
    expect(r.changes).toMatchObject({ state: 'down', reason: 'crashLoop', restartHelps: true });
    expect(r.message).toMatch(/kept crashing/);
  });

  it('plugin_host_restart refuses a running host as plugin_host_running and restarts with force', async () => {
    const running = fake({ ok: true, data: { state: 'up', reason: null, pid: 7, attempts: 0, restartHelps: true } }, {
      ok: false,
      errorCode: 'PLUGIN_HOST_RUNNING',
      error: 'running',
    });
    _setCorePluginHostEngineForTests(async () => running.engine);
    const refused = await pluginHostRestart.handler({});
    expect(refused.success).toBe(false);
    expect(refused.error).toBe('plugin_host_running');
    expect(running.forces).toEqual([false]);

    const ok = fake(
      { ok: true, data: { state: 'up', reason: null, pid: 7, attempts: 0, restartHelps: true } },
      { ok: true, data: { ok: true, state: { state: 'starting', reason: null, pid: null, attempts: 0, restartHelps: true } } }
    );
    _setCorePluginHostEngineForTests(async () => ok.engine);
    const done = await pluginHostRestart.handler({ force: true });
    expect(done.success).toBe(true);
    expect(ok.forces).toEqual([true]);
    expect(done.changes).toMatchObject({ state: 'starting' });
  });
});

describe("the project menu's Restart (S-533)", () => {
  it('never forces, and tells a running host in user words, not the force hint', async () => {
    const running = fake({ ok: true, data: down('crashLoop', true) }, { ok: false, errorCode: 'PLUGIN_HOST_RUNNING', error: 'running' });
    _setCorePluginHostEngineForTests(async () => running.engine);
    const r = await restartPluginHostForUser();
    expect(running.forces).toEqual([false]);
    expect(r).toEqual({ success: true, errorCode: 'running', userMessage: 'Plugins are running again.' });
    expect(r.userMessage).not.toMatch(/force/i);

    const ok = fake(
      { ok: true, data: down('crashLoop', true) },
      { ok: true, data: { ok: true, state: { state: 'starting', reason: null, pid: null, attempts: 3, restartHelps: true } } }
    );
    _setCorePluginHostEngineForTests(async () => ok.engine);
    expect((await restartPluginHostForUser()).success).toBe(true);
    expect(ok.forces).toEqual([false]);

    const none = fake({ ok: true, data: down('crashLoop', true) }, { ok: false, errorCode: 'NO_PLUGIN_HOST', error: 'none' });
    _setCorePluginHostEngineForTests(async () => none.engine);
    const n = await restartPluginHostForUser();
    expect(n.success).toBe(false);
    expect(none.forces).toEqual([false]);
  });

  it('a success with no state in the reply claims no restart can help', async () => {
    const f = fake({ ok: true, data: down('crashLoop', true) }, { ok: true, data: { ok: true } as unknown as { ok: boolean; state: CorePluginHostState } });
    _setCorePluginHostEngineForTests(async () => f.engine);
    const r = await restartCorePluginHost(false);
    expect(r.ok && r.view.restartHelps).toBe(false);
  });

  it('the cached line is cleared (a project closed)', async () => {
    await relayCorePluginHostEvent({ state: 'down', reason: 'crashLoop', pid: null, attempts: 3, restartHelps: true });
    expect(currentPluginHostView()).not.toBeNull();
    clearCorePluginHostView();
    expect(currentPluginHostView()).toBeNull();
  });
});

describe('what a track says while its plugin is gone', () => {
  const track = (...slots: Array<[type: string, enabled: boolean]>) =>
    ({ chain: slots.map(([type, enabled], i) => ({ type, enabled, id: `s${i}`, fields: {} })) });
  const hosted = track(['external', true]), effectOnly = track(['sampler', true], ['external', true]);
  const own = track(['sampler', true]), off = track(['external', false]);
  const tell = (state: string, restartHelps = true) =>
    relayCorePluginHostEvent({ state, reason: state === 'down' ? 'crashLoop' : null, pid: null, attempts: 1, restartHelps });

  it('restarting, then stopped, on the tracks that hold a hosted plugin and on no other', async () => {
    await tell('backoff');
    expect([hosted, effectOnly, own, off].map((t) => trackSoundNotice(t)?.title ?? null)).toEqual(['Plugin restarting', 'Plugin restarting', null, null]);
    await tell('down');
    expect(trackSoundNotice(hosted)).toEqual({ title: 'Plugin stopped', message: expect.stringContaining('Restart') });
    await tell('down', false);
    expect(trackSoundNotice(hosted)?.message).not.toContain('Restart');
  });

  it('nothing while the host starts, runs, or was never heard of', async () => {
    for (const state of ['none', 'starting', 'up']) { await tell(state); expect(trackSoundNotice(hosted)).toBeNull(); }
    clearCorePluginHostView();
    expect(trackSoundNotice(hosted)).toBeNull();
  });
});

describe('unsaved changes that a crash cost', () => {
  const up = (...droppedEdits: unknown[]) => ({ state: 'up', reason: null, pid: 7, attempts: 0, restartHelps: true, droppedEdits });
  const surge = (count: number) => ({ slotId: 'one', plugin: 'Surge XT', count });
  const delay = { slotId: 'two', plugin: 'Delay', count: 2 };

  it('are told once for each loss: which plugin, what is gone and what is back', async () => {
    await relayCorePluginHostEvent(up());
    expect(mockToasts).toEqual([]);
    await relayCorePluginHostEvent(up(surge(1)));
    await relayCorePluginHostEvent(up(surge(1)));
    expect(mockToasts).toHaveLength(1);
    expect(mockToasts[0]!.message).toBe('After a plugin crash, the last unsaved changes in Surge XT on "Lead" could not be brought back. Its saved setting is back.');
    await relayCorePluginHostEvent(up(surge(1), delay));
    expect(mockToasts).toHaveLength(2);
    expect(mockToasts[1]!.message).toContain('changes in Delay could not');
    await relayCorePluginHostEvent(up(surge(4), { ...delay, count: 3 }));
    expect(mockToasts).toHaveLength(3);
    expect(mockToasts[2]!.message).toContain('in Surge XT on "Lead" and Delay could not be brought back. Their saved settings are back.');
  });

  it('are counted anew in the next project', async () => {
    await relayCorePluginHostEvent(up(surge(1)));
    clearCorePluginHostView();
    await relayCorePluginHostEvent(up(surge(1)));
    expect(mockToasts).toHaveLength(2);
  });

  it('are read by a tool without a window, which does not take the notice away', async () => {
    _setCorePluginHostEngineForTests(async () => fake({ ok: true, data: up(surge(1)) as CorePluginHostState }).engine);
    const read = await pluginHostStatus.handler({});
    expect(read).toMatchObject({ success: true, changes: { state: 'up', lostChanges: [{ plugin: 'Surge XT', track: 'Lead', slotId: 'one', count: 1 }] } });
    expect(read.message).toContain('Surge XT on "Lead"');
    expect(mockToasts).toEqual([]);
    await relayCorePluginHostEvent(up(surge(1)));
    expect(mockToasts).toHaveLength(1);
  });

  it('an engine that does not count them, or counts them wrongly, changes nothing', async () => {
    const { droppedEdits: _none, ...old } = up();
    await relayCorePluginHostEvent(old);
    await relayCorePluginHostEvent(up(null, { slotId: 'one' }, surge(0)));
    expect(mockToasts).toEqual([]);
    expect(currentPluginHostView()).toMatchObject({ state: 'up', lostChanges: [], message: null });
  });
});
