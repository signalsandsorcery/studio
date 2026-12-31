import pin from '../browserFxRack.pin.json';
import {
  addPanelFx, availableWebFx, delayTime, fxAtTempo, NOTE_LENGTHS, panelFxLatency, panelFxParams, renewPanelFx, setPanelFxParam, toPanelFxChain,
  toRackFx, WEB_FX, webFxSpec, type PanelFx,
} from '../browserPanelFx';

/** The module's effects by their numbers. Its last one, a duck, needs a second sound to listen to, and is not offered. */
const RACK = ['web-delay', 'web-chorus', 'web-filter', 'web-drive', 'web-tremolo', 'web-equalizer', 'web-compressor-2', 'web-limiter-2', 'web-reverb-2'];
const OLD = ['web-eq-3band', 'web-compressor', 'web-limiter', 'web-reverb'];
const one = (pluginId: string): PanelFx => (addPanelFx([], pluginId) as PanelFx[])[0];

describe('the effects that the rack plays', () => {
  it('are numbered as the rack numbers its kinds, and the four older ones are not the rack\'s', () => {
    expect(WEB_FX.filter((fx) => fx.rack !== undefined).map((fx) => [fx.pluginId, fx.rack])).toEqual(RACK.map((id, kind) => [id, kind]));
    expect(WEB_FX.map((fx) => fx.pluginId).slice(0, 4)).toEqual(OLD);
    expect(toRackFx(one('web-reverb'))).toBeNull();
    expect(toRackFx({ pluginId: 'web-newer', enabled: true, params: {} })).toBeNull();
  });

  it('are all that is offered: an older one stays in the songs that have it', () => {
    expect(availableWebFx().map((fx) => fx.pluginId)).toEqual(RACK);
    const old = [{ pluginId: 'web-limiter', enabled: true, params: { ceilingDb: -6, releaseMs: 90 } }];
    expect(toPanelFxChain(old)).toEqual(old);
  });

  // The pin's knobs are read from the built module (scripts/build-fx-rack.js): lowest, highest, start, choice or not.
  it.each(RACK)('%s has the knobs of the module, in its order, with its ranges and starts', (pluginId) => {
    const spec = webFxSpec(pluginId)!;
    const ours = spec.params.filter((p) => !p.own).map((p) => [p.min, p.max, p.initial, p.choices ? 1 : 0].map(Math.fround));
    expect(ours).toEqual(pin.knobs[spec.rack!]);
    for (const p of spec.params.filter((each) => each.choices)) expect(p.choices).toHaveLength(p.max + 1);
  });

  it('there is a row for every kind of the module but the duck', () => {
    expect(pin.knobs).toHaveLength(RACK.length + 1);
  });

  it.each([44_100, 48_000] as const)('are as late as the module says at %i Hz, also while they are off', (rate) => {
    for (const enabled of [true, false]) {
      expect(RACK.map((id) => Math.round(panelFxLatency([{ ...one(id), enabled }], rate) * rate))).toEqual(pin.late[rate].slice(0, RACK.length));
    }
    // The browser's own compressor in an older song: 6 ms, and only while it is on. Beside a new limiter both count.
    const both = [one('web-compressor'), one('web-limiter-2')];
    expect(Math.round(panelFxLatency(both, rate) * rate)).toBe(Math.floor(0.006 * rate) + pin.late[rate][7]);
  });

  it('goes to the rack with a value for each knob, in the rack\'s order', () => {
    expect(toRackFx(one('web-delay'))).toEqual({ kind: 0, bypass: false, values: [375, 0.35, 0.2, 0.3, 0] });
    const [changed] = toPanelFxChain([{ pluginId: 'web-tremolo', enabled: false, params: { rateHz: 99, shape: 2, depth: 0.25 } }]);
    expect(toRackFx(changed)).toEqual({ kind: 4, bypass: true, values: [20, 0.25, 2, 0] });
    // A value that was lost on the way is the knob's start.
    expect(toRackFx({ pluginId: 'web-drive', enabled: true, params: { driveDb: 30 } })?.values).toEqual([30, 5000, -12, 1]);
  });

  it('a choice is a whole number, however it is set', () => {
    const chain = [one('web-filter')];
    expect(setPanelFxParam(chain, 0, 'type', 1.4)?.[0].params.type).toBe(1);
    expect(setPanelFxParam(chain, 0, 'type', 1.6)?.[0].params.type).toBe(2);
    expect(setPanelFxParam(chain, 0, 'type', 9)?.[0].params.type).toBe(2);
    expect(toPanelFxChain([{ pluginId: 'web-delay', params: { pingPong: 0.7 } }])[0].params.pingPong).toBe(1);
    // An amount is not rounded.
    expect(setPanelFxParam(chain, 0, 'resonance', 1.234)?.[0].params.resonance).toBe(1.234);
  });

  it('an agent reads what each number of a choice is', () => {
    const knobs = panelFxParams(one('web-filter'));
    expect(knobs[0]).toEqual({ index: 0, name: 'Type', value: 0, min: 0, max: 2, unit: '0 Low pass, 1 Band pass, 2 High pass' });
    expect(knobs[1]).toEqual({ index: 1, name: 'Cutoff', value: 1000, min: 20, max: 20000, unit: 'Hz' });
  });
});

describe('a delay that keeps to a note length', () => {
  const delay = (params: Record<string, number>): PanelFx => toPanelFxChain([{ pluginId: 'web-delay', params }])[0];
  const number = (name: string): number => 1 + NOTE_LENGTHS.findIndex(([each]) => each === name);

  it.each([
    ['1/1', 120, 2000], ['1/2', 120, 1000], ['1/2 dotted', 120, 1500], ['1/2 triplet', 120, 2000 / 3], ['1/4', 120, 500],
    ['1/4 dotted', 120, 750], ['1/4 triplet', 120, 1000 / 3], ['1/8', 120, 250], ['1/8 dotted', 120, 375], ['1/8 triplet', 120, 500 / 3],
    ['1/16', 120, 125], ['1/16 dotted', 120, 187.5], ['1/16 triplet', 120, 250 / 3], ['1/32', 120, 62.5], ['1/8 dotted', 174, 45_000 / 174],
  ])('%s at %d BPM', (name, bpm, ms) => {
    const time = delayTime(delay({ length: number(name) }), bpm);
    expect(time?.ms).toBeCloseTo(ms, 6);
    expect(time?.whole).toBe(true);
    expect(toRackFx(fxAtTempo([delay({ length: number(name) })], bpm)[0])?.values[0]).toBeCloseTo(ms, 6);
  });

  it('holds three seconds at most, and says so', () => {
    expect(delayTime(delay({ length: number('1/1') }), 60)).toEqual({ ms: 3000, whole: false });
  });

  it('a delay of an older song keeps its own time at every tempo; a new one starts at a dotted eighth', () => {
    const old = delay({ timeMs: 412, feedback: 0.5 });
    expect(old.params.length).toBe(0);
    for (const bpm of [60, 174]) expect(toRackFx(fxAtTempo([old], bpm)[0])?.values[0]).toBe(412);
    expect(NOTE_LENGTHS[one('web-delay').params.length - 1][0]).toBe('1/8 dotted');
  });

  it('is free again when a time is set, and nothing else in a chain is touched by the tempo', () => {
    expect(setPanelFxParam([one('web-delay')], 0, 'timeMs', 250)?.[0].params).toMatchObject({ timeMs: 250, length: 0 });
    const other = one('web-filter');
    expect(fxAtTempo([other], 90)[0]).toBe(other);
  });
});

describe('the new effect in the place of an older one', () => {
  it.each(OLD)('%s: what both have stays as it was set, and it is still on or off', (id) => {
    const spec = webFxSpec(id)!;
    const params = Object.fromEntries(spec.params.map((p) => [p.key, p.min + p.step]));
    const chain = [one('web-drive'), { pluginId: id, enabled: false, params }];
    const next = renewPanelFx(chain, 1)!;
    expect(next[0]).toBe(chain[0]);
    expect(next[1]).toMatchObject({ pluginId: spec.newer, enabled: false, params });
    for (const p of webFxSpec(spec.newer)!.params) if (!(p.key in params)) expect(next[1].params[p.key]).toBe(p.initial);
    expect(renewPanelFx(next, 1)).toBeNull();
  });
});
