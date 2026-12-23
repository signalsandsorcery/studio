import {
  addPanelFx, enablePanelFx, MAX_PANEL_FX, movePanelFx, panelFxLatency, removePanelFx, setPanelFxParam, toPanelFxChain, type PanelFx,
} from '../browserPanelFx';
import { toPanelBus } from '../browserMixer';

const add = (chain: readonly PanelFx[], id: string): PanelFx[] => {
  const next = addPanelFx(chain, id);
  if (!next) throw new Error(`refused ${id}`);
  return next;
};
const ids = (chain: readonly PanelFx[] | null): string[] | null => chain && chain.map((fx) => fx.pluginId);

describe("a panel's effect chain", () => {
  const three = add(add(add([], 'web-eq-3band'), 'web-compressor'), 'web-reverb');

  it('takes the same effect twice, up to its limit, and nothing it does not know', () => {
    expect(ids(add(three, 'web-eq-3band'))).toHaveLength(4);
    expect(addPanelFx([], 'some-vst')).toBeNull();
    expect(addPanelFx(Array.from({ length: MAX_PANEL_FX }, () => three[0]), 'web-reverb')).toBeNull();
  });

  it('moves an effect to the place named, either way', () => {
    expect(ids(movePanelFx(three, 0, 2))).toEqual(['web-compressor', 'web-reverb', 'web-eq-3band']);
    expect(ids(movePanelFx(three, 2, 0))).toEqual(['web-reverb', 'web-eq-3band', 'web-compressor']);
  });

  it('refuses a place that is not there', () => {
    for (const index of [-1, 3, 0.5, Number.NaN, '0', undefined]) {
      expect(removePanelFx(three, index)).toBeNull();
      expect(enablePanelFx(three, index, false)).toBeNull();
      expect(movePanelFx(three, 0, index)).toBeNull();
      expect(setPanelFxParam(three, index, 'mix', 1)).toBeNull();
    }
  });

  it('keeps a value within its range and refuses a value the effect does not have', () => {
    expect(setPanelFxParam(three, 2, 'mix', 9)?.[2].params.mix).toBe(1);
    expect(setPanelFxParam(three, 0, 'mix', 1)).toBeNull();
    expect(setPanelFxParam(three, 2, 'mix', Number.NaN)).toBeNull();
  });

  it('reads a stored chain safely, and a bus without effects stores none', () => {
    expect(toPanelFxChain([{ pluginId: 'web-reverb', enabled: false, params: { mix: 'x', decaySec: 1e9, other: 1 } }, null, { pluginId: '__proto__' }]))
      .toEqual([{ pluginId: 'web-reverb', enabled: false, params: { mix: 0.15, decaySec: 8 } }]);
    expect(toPanelFxChain(Array.from({ length: 5000 }, () => three[0]))).toHaveLength(MAX_PANEL_FX);
    expect(toPanelBus({ volumeDb: -3, fx: [] })).not.toHaveProperty('fx');
    expect(toPanelBus({ fx: three }).fx).toEqual(three);
  });

  it('counts the delay of the effects that look ahead, only while they are on', () => {
    expect(panelFxLatency(three, 48000) * 48000).toBeCloseTo(288);
    expect(panelFxLatency(enablePanelFx(three, 1, false) ?? [], 48000)).toBe(0);
  });
});
