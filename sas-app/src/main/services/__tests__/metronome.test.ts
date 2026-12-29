/**
 * The metronome's one path on Desktop (services/metronome.ts) and its two tools: the engine's click is switched and
 * read through the engine, an engine without one is reported and never faked, and the preference is this computer's.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { METRONOME_SETTING_KEY, METRONOME_UNSUPPORTED, MetronomeError, _setMetronomeDepsForTests, getMetronome, metronomeFollowsEngine, setMetronome } from '../metronome';
import { metronome_get, metronome_set, metronomeTools } from '../../tools/metronome-tools';
import { classifyToolForCore } from '../../tools/tool-core-classification';

type Reply = { ok: boolean; data?: unknown; error?: string; errorCode?: string };

/** An engine with a click (as the Core will answer), one without (today's), and one that fails. */
class FakeEngine {
  enabled = false;
  calls: string[] = [];
  mode: 'click' | 'no-click' | 'down' | 'set-ignored' | 'silent' = 'click';

  private answer(): Reply {
    if (this.mode === 'no-click') return { ok: false, errorCode: 'METHOD_NOT_FOUND', error: 'Method not found' };
    if (this.mode === 'down') return { ok: false, errorCode: 'RPC_TIMEOUT', error: 'no answer in 5 s' };
    if (this.mode === 'silent') return { ok: true, data: {} };
    return { ok: true, data: { enabled: this.enabled } };
  }

  async transportGetMetronome(): Promise<Reply> {
    this.calls.push('get');
    return this.answer();
  }

  async transportSetMetronome(enabled: boolean): Promise<Reply> {
    this.calls.push(`set ${enabled}`);
    if (this.mode === 'click') this.enabled = enabled;
    return this.answer();
  }
}

let engine: FakeEngine;
let preference: boolean;
let written: boolean[];

beforeEach(() => {
  engine = new FakeEngine();
  preference = false;
  written = [];
  _setMetronomeDepsForTests({
    engine: async () => engine,
    readPreference: () => preference,
    writePreference: (enabled) => { preference = enabled; written.push(enabled); },
  });
});

afterEach(() => {
  _setMetronomeDepsForTests(null);
});

describe('the metronome service', () => {
  it('is off by default, on an engine that has a click', async () => {
    expect(await getMetronome()).toEqual({ enabled: false, supported: true });
    expect(engine.calls).toEqual(['get']);
  });

  it('an engine that restarted clicks again when a project opens, with no read by a page or a tool, and the button is told', async () => {
    preference = true; // switched on before the restart; the new engine starts with the click off
    let fire: (e: { eventName: string }) => void = () => undefined;
    let told = 0;
    const off = metronomeFollowsEngine((l) => { fire = l; return () => { fire = () => undefined; }; }, () => { told++; });
    fire({ eventName: 'transportStateChanged' });
    await new Promise((r) => setImmediate(r));
    expect(engine.calls).toEqual([]);
    fire({ eventName: 'projectLoaded' });
    await new Promise((r) => setImmediate(r));
    expect(engine.enabled).toBe(true);
    expect(told).toBe(1);
    expect(written).toEqual([]);
    off();
  });

  it('a switch is the engine\u2019s: the answer is its state, and the preference is written after it', async () => {
    expect(await setMetronome(true)).toEqual({ enabled: true, supported: true });
    expect(engine.enabled).toBe(true);
    expect(written).toEqual([true]);
    expect(await getMetronome()).toEqual({ enabled: true, supported: true });
    expect(await setMetronome(false)).toEqual({ enabled: false, supported: true });
    expect(written).toEqual([true, false]);
    expect(engine.calls).toEqual(['set true', 'get', 'set false']);
  });

  it('the same value again is sent again and answered again', async () => {
    await setMetronome(true);
    await setMetronome(true);
    expect(engine.calls).toEqual(['set true', 'set true']);
  });

  it('an engine started since the last switch is put where this computer\u2019s preference is, on the next read', async () => {
    preference = true;
    expect(await getMetronome()).toEqual({ enabled: true, supported: true });
    expect(engine.calls).toEqual(['get', 'set true']);
    expect(engine.enabled).toBe(true);
    expect(written).toEqual([]);
  });

  it('a preference that cannot be applied is not shown as applied: the read says what the engine does', async () => {
    preference = true;
    engine.mode = 'set-ignored';
    expect(await getMetronome()).toEqual({ enabled: false, supported: true });
  });

  it('an engine without a click reads unsupported with the reason, and off whatever the preference says', async () => {
    engine.mode = 'no-click';
    preference = true;
    expect(await getMetronome()).toEqual({ enabled: false, supported: false, reason: METRONOME_UNSUPPORTED });
    expect(engine.calls).toEqual(['get']);
  });

  it('a switch on an engine without a click is refused and changes nothing', async () => {
    engine.mode = 'no-click';
    await expect(setMetronome(true)).rejects.toMatchObject({ code: 'METRONOME_UNAVAILABLE', message: METRONOME_UNSUPPORTED });
    expect(written).toEqual([]);
    expect(preference).toBe(false);
  });

  it.each(['yes', 1, null, undefined])('anything but true or false (%p) is refused before the engine is asked', async (value) => {
    await expect(setMetronome(value)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(engine.calls).toEqual([]);
    expect(written).toEqual([]);
  });

  it('an engine that does not answer is an error, never "unsupported" and never a written preference', async () => {
    engine.mode = 'down';
    await expect(getMetronome()).rejects.toBeInstanceOf(MetronomeError);
    await expect(getMetronome()).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    await expect(setMetronome(true)).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    expect(written).toEqual([]);
  });

  it('a reply that does not say on or off is not taken for success', async () => {
    engine.mode = 'silent';
    await expect(getMetronome()).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    await expect(setMetronome(true)).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    expect(written).toEqual([]);
  });

  it('an engine that answers the other state than asked is not taken for success', async () => {
    engine.mode = 'set-ignored';
    await expect(setMetronome(true)).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    expect(written).toEqual([]);
  });
});

describe('the metronome tools', () => {
  const run = (tool: typeof metronome_get, params: Record<string, unknown> = {}) => tool.handler(params);

  it('metronome_get answers enabled and supported, read-only', async () => {
    expect(metronome_get.readOnly).toBe(true);
    expect(await run(metronome_get)).toMatchObject({ success: true, action: 'metronome_get', changes: { enabled: false, supported: true } });
    expect(written).toEqual([]);
  });

  it('metronome_set switches, answers the engine\u2019s state and announces the setting', async () => {
    const on = await run(metronome_set, { enabled: true });
    expect(on).toMatchObject({ success: true, action: 'metronome_set', changes: { enabled: true, supported: true } });
    expect(on.events?.map((e) => [e.type, e.payload])).toEqual([['settings:changed', { key: METRONOME_SETTING_KEY }]]);
    expect(await run(metronome_get)).toMatchObject({ changes: { enabled: true, supported: true } });
  });

  it('on an engine without a click: the read succeeds and says so, the switch is refused with nothing changed and no event', async () => {
    engine.mode = 'no-click';
    expect(await run(metronome_get)).toMatchObject({ success: true, message: METRONOME_UNSUPPORTED, changes: { enabled: false, supported: false, reason: METRONOME_UNSUPPORTED } });
    const refused = await run(metronome_set, { enabled: true });
    expect(refused).toMatchObject({ success: false, error: 'METRONOME_UNAVAILABLE', message: METRONOME_UNSUPPORTED });
    expect(refused.events).toBeUndefined();
    expect(refused.remediation).toMatchObject({ category: 'engine_feature_unavailable' });
    expect(written).toEqual([]);
  });

  it('a bad value and a silent engine are refusals with their own category', async () => {
    expect((await run(metronome_set, { enabled: 'on' })).remediation).toMatchObject({ category: 'validation_failed' });
    engine.mode = 'down';
    expect(await run(metronome_get)).toMatchObject({ success: false, error: 'ENGINE_ERROR' });
    expect((await run(metronome_set, { enabled: true })).remediation).toMatchObject({ category: 'engine_unreachable' });
  });

  it('both run as they are on a project of the new engine (the engine\u2019s own session state)', () => {
    for (const tool of metronomeTools) expect(classifyToolForCore(tool.name)).toEqual({ core: 'native', route: 'as-is', why: 'engine-session' });
  });
});

describe('the PluginHost metronome handlers on core projects', () => {
  it('reads, switches, emits settings:changed, and maps refusals to PluginError codes', async () => {
    const { CORE_DECK_HOST_HANDLERS } = await import('../core-deck-host');
    const coreState = await import('../core-project-state');
    const { DomainEventBus } = await import('../domain-event-bus');

    const spy = jest.spyOn(coreState, 'getCurrentCoreProject').mockReturnValue({
      id: 'core:test',
      path: '/tmp/test.sasproj',
      mode: 'package',
      readOnly: false,
      openedAt: 1,
      openEpoch: 1,
    } as never);

    const emitted: Array<{ type: string; payload: unknown }> = [];
    const off = DomainEventBus.getInstance().subscribe('settings:changed', (e) => {
      emitted.push({ type: e.type, payload: e.payload });
    });

    try {
      const call = { pluginId: '@signalsandsorcery/recorder', projectRef: 'core:test', activeSceneId: 's1' };
      expect(await CORE_DECK_HOST_HANDLERS.getMetronome(call, [])).toEqual({ enabled: false, supported: true });
      expect(await CORE_DECK_HOST_HANDLERS.setMetronome(call, [true])).toEqual({ enabled: true, supported: true });
      expect(emitted).toEqual([{ type: 'settings:changed', payload: { key: METRONOME_SETTING_KEY } }]);

      await expect(CORE_DECK_HOST_HANDLERS.setMetronome(call, ['on'])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      engine.mode = 'no-click';
      expect(await CORE_DECK_HOST_HANDLERS.getMetronome(call, [])).toEqual({
        enabled: false,
        supported: false,
        reason: METRONOME_UNSUPPORTED,
      });
      await expect(CORE_DECK_HOST_HANDLERS.setMetronome(call, [true])).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' });

      await expect(
        CORE_DECK_HOST_HANDLERS.getMetronome({ ...call, projectRef: 'core:other' }, []),
      ).rejects.toMatchObject({ code: 'NO_PROJECT' });
    } finally {
      off();
      spy.mockRestore();
    }
  });
});

describe('disabling Recorder silences the metronome', () => {
  it('turns off an active click and emits settings:changed when @signalsandsorcery/recorder is disabled', async () => {
    const { PluginRegistry } = await import('../plugin-registry');
    const enabledStore = await import('../plugin-enabled-store');
    const { DomainEventBus } = await import('../domain-event-bus');
    const { applyPluginEnabled } = await import('../plugin-enable-service');

    const regSpy = jest.spyOn(PluginRegistry, 'getInstance').mockReturnValue({
      setEnabled: jest.fn(async () => undefined),
      get: jest.fn(() => ({ manifest: { id: '@signalsandsorcery/recorder' }, status: 'disabled' })),
      activate: jest.fn(async () => undefined),
    } as never);
    const persistSpy = jest.spyOn(enabledStore, 'setPersistedEnabled').mockImplementation(() => undefined);

    const emitted: Array<{ type: string; payload: unknown }> = [];
    const off = DomainEventBus.getInstance().subscribe('settings:changed', (e) => {
      emitted.push({ type: e.type, payload: e.payload });
    });

    try {
      await setMetronome(true);
      expect(engine.enabled).toBe(true);
      await applyPluginEnabled('@signalsandsorcery/recorder', false);
      expect(engine.enabled).toBe(false);
      expect(preference).toBe(false);
      expect(emitted).toEqual([{ type: 'settings:changed', payload: { key: METRONOME_SETTING_KEY } }]);
    } finally {
      off();
      regSpy.mockRestore();
      persistSpy.mockRestore();
    }
  });
});
