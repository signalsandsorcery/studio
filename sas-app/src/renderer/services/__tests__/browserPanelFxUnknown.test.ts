import {
  addPanelFx, enablePanelFx, FX_NOT_AVAILABLE, movePanelFx, panelFxEntries, panelFxLatency, panelFxParams, playedPanelFx, removePanelFx,
  setPanelFxParam, toPanelFxChain, type PanelFx,
} from '../browserPanelFx';
import { fxCall } from '../browserFxCalls';
import { toPanelBus } from '../browserMixer';

// A song from a newer version: its second effect is one this version does not have.
const stored = [
  { pluginId: 'web-reverb', enabled: true, params: { mix: 0.3, decaySec: 2 } },
  { pluginId: 'web-shimmer-9', enabled: false, params: { timeMs: 375, feedback: 0.45, pingPong: 1 } },
  { pluginId: 'web-limiter', enabled: true, params: { ceilingDb: -1, releaseMs: 60 } },
];
const newer: PanelFx = { pluginId: 'web-shimmer-9', enabled: false, params: { timeMs: 375, feedback: 0.45, pingPong: 1 } };

describe('an effect this version does not have', () => {
  const chain = toPanelFxChain(stored);

  it('is kept in the chain with its values as they came', () => {
    expect(chain).toHaveLength(3);
    expect(chain[1]).toStrictEqual(newer);
    expect(toPanelBus({ fx: stored }).fx?.[1]).toStrictEqual(newer);
  });

  it('is written as it was read: opening and saving such a song gives the same effect back, and no word about this version', () => {
    // What is saved is the chain as it is held; a file holds nothing but the effect.
    const saved = JSON.parse(JSON.stringify(chain)) as unknown;
    expect(saved).toStrictEqual(stored);
    expect(JSON.stringify(saved)).toBe(JSON.stringify(stored));
    const again = toPanelFxChain(saved);
    expect(JSON.parse(JSON.stringify(toPanelFxChain(JSON.parse(JSON.stringify(again)))))).toStrictEqual(stored);
    // After every edit of the chain as well.
    const edited = [movePanelFx(chain, 1, 0), enablePanelFx(chain, 1, false), setPanelFxParam(chain, 0, 'mix', 0.5), removePanelFx(chain, 0)];
    for (const next of edited) expect(JSON.stringify(next)).not.toMatch(/unknown|available/);
    expect(toPanelBus({ fx: stored }).fx).toStrictEqual(stored);
  });

  it('is listed by its id with the words that it is not available, and has no knobs', () => {
    // A panel gets exactly what it got before: the words are in the name.
    expect(panelFxEntries(chain)).toEqual([
      { index: 0, pluginId: 'web-reverb', name: 'Reverb (older)', enabled: true },
      { index: 1, pluginId: 'web-shimmer-9', name: 'web-shimmer-9 (not available in this version)', enabled: false },
      { index: 2, pluginId: 'web-limiter', name: 'Limiter (older)', enabled: true },
    ]);
    expect(panelFxParams(chain[1])).toEqual([]);
    expect(setPanelFxParam(chain, 1, 'timeMs', 100)).toBeNull();
    expect(FX_NOT_AVAILABLE).toBe('not available in this version');
  });

  it('is named to an agent with the same words, whichever way it asks, and takes no value from it', async () => {
    const place = { read: () => chain, bpm: () => 120, save: async () => ({ success: true, chain }) };
    expect(await fxCall('params', 'getPanelBusFxParams', [1], place)).toEqual({ name: 'web-shimmer-9 (not available in this version)', params: [] });
    expect(JSON.stringify(await fxCall('set', 'setPanelBusFxParam', [1, 0, 100], place))).toContain('There is no such knob on this effect');
    expect(JSON.stringify(await fxCall('load', 'loadPanelBusFx', ['web-shimmer-9'], place))).toContain('PLUGIN_NOT_FOUND');
  });

  it('is not played and adds no delay', () => {
    expect(playedPanelFx(chain).map((fx) => fx.pluginId)).toEqual(['web-reverb', 'web-limiter']);
    const on = enablePanelFx(chain, 1, true) ?? [];
    expect(playedPanelFx(on)).toHaveLength(2);
    expect(panelFxLatency(on, 48000)).toBe(panelFxLatency([chain[2]], 48000));
  });

  it('stays what it is when its neighbours are edited, and can be moved, switched and removed', () => {
    const edited = setPanelFxParam(chain, 0, 'mix', 0.5) ?? [];
    expect(edited[1]).toEqual(newer);
    expect(movePanelFx(chain, 1, 0)?.[0]).toEqual(newer);
    expect(enablePanelFx(chain, 1, true)?.[1]).toEqual({ ...newer, enabled: true });
    expect(removePanelFx(chain, 1)?.map((fx) => fx.pluginId)).toEqual(['web-reverb', 'web-limiter']);
  });

  it('cannot be added by hand', () => {
    expect(addPanelFx([], 'web-shimmer-9')).toBeNull();
  });

  it('a file cannot say which effects this version has: its word about that is left out', () => {
    const [has, hasNot] = toPanelFxChain([
      { pluginId: 'web-reverb', unknown: true, params: { mix: 9, other: 1 } },
      { pluginId: 'web-shimmer-9', unknown: false, available: true, params: { size: 3 } },
    ]);
    expect(has).toStrictEqual({ pluginId: 'web-reverb', enabled: true, params: { mix: 1, decaySec: 1.4 } });
    expect(hasNot).toStrictEqual({ pluginId: 'web-shimmer-9', enabled: true, params: { size: 3 } });
    expect(panelFxEntries([has, hasNot]).map((entry) => entry.name)).toEqual(['Reverb (older)', 'web-shimmer-9 (not available in this version)']);
  });

  it('keeps only what an effect of Web can look like', () => {
    const long = `web-${'a'.repeat(61)}`;
    const names = ['some-vst', '__proto__', 'web-', 'web-UPPER', 'web-a b', 'web--a', long, 7, null];
    expect(toPanelFxChain(names.map((pluginId) => ({ pluginId })))).toEqual([]);
    expect(toPanelFxChain([{ pluginId: long.slice(0, 64) }])).toHaveLength(1);
    const many = Object.fromEntries(Array.from({ length: 100 }, (_, n) => [`p${n}`, n]));
    const [fx] = toPanelFxChain([{ pluginId: 'web-new', params: { ...many, text: 'x', inf: Infinity, nan: Number.NaN, 'bad key': 1, __proto__x: 1 } }]);
    expect(Object.keys(fx.params)).toHaveLength(32);
    expect(Object.values(fx.params).every((value) => Number.isFinite(value))).toBe(true);
    const [odd] = toPanelFxChain([{ pluginId: 'web-new', params: { ok: 1, text: 'x', inf: Infinity, nan: Number.NaN, 'bad key': 1, _hidden: 1 } }]);
    expect(odd.params).toEqual({ ok: 1 });
  });
});
