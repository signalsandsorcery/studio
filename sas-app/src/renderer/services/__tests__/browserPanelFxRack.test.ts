import pin from '../browserFxRack.pin.json';
import { addPanelFx, panelFxParams, setPanelFxParam, toPanelFxChain, toRackFx, WEB_FX, webFxSpec, type PanelFx } from '../browserPanelFx';

const RACK = ['web-delay', 'web-chorus', 'web-filter', 'web-drive', 'web-tremolo'];
const one = (pluginId: string): PanelFx => (addPanelFx([], pluginId) as PanelFx[])[0];

describe('the five effects that the rack plays', () => {
  it('are numbered as the rack numbers its kinds, and the four older ones are not the rack\'s', () => {
    expect(WEB_FX.filter((fx) => fx.rack !== undefined).map((fx) => [fx.pluginId, fx.rack])).toEqual(RACK.map((id, kind) => [id, kind]));
    expect(WEB_FX.map((fx) => fx.pluginId).slice(0, 4)).toEqual(['web-eq-3band', 'web-compressor', 'web-limiter', 'web-reverb']);
    expect(toRackFx(one('web-reverb'))).toBeNull();
    expect(toRackFx({ pluginId: 'web-newer', enabled: true, params: {} })).toBeNull();
  });

  // The pin's knobs are read from the built module (scripts/build-fx-rack.js): lowest, highest, start, choice or not.
  it.each(RACK)('%s has the knobs of the module, in its order, with its ranges and starts', (pluginId) => {
    const spec = webFxSpec(pluginId)!;
    const ours = spec.params.map((p) => [p.min, p.max, p.initial, p.choices ? 1 : 0].map(Math.fround));
    expect(ours).toEqual(pin.knobs[spec.rack!]);
    for (const p of spec.params.filter((each) => each.choices)) expect(p.choices).toHaveLength(p.max + 1);
  });

  it('there is a row for every kind of the module, and no other', () => {
    expect(pin.knobs).toHaveLength(RACK.length);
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
