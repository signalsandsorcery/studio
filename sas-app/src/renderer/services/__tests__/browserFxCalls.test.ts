import { fxCall, type FxChainPlace } from '../browserFxCalls';
import { openFxEditor, showFxEditor } from '../browserFxEditor';
import { addPanelFx, type PanelFx } from '../browserPanelFx';

/** A chain whose saves wait for each other, as a project's do. */
function place(first: PanelFx[]): FxChainPlace & { chain: () => PanelFx[] } {
  let chain = first;
  let turn: Promise<unknown> = Promise.resolve();
  return {
    chain: () => chain,
    read: () => chain,
    bpm: () => 96,
    save: (change) => {
      const mine = turn.then(() => new Promise((done) => { setTimeout(done, 5); })).then(() => {
        const next = change(chain);
        if (next) chain = next;
        return { success: true, chain: next };
      });
      turn = mine;
      return mine;
    },
  };
}
const eq = addPanelFx([], 'web-eq-3band') as PanelFx[];

describe('effect edits made at once', () => {
  afterEach(() => showFxEditor(null));

  it('keeps every knob that was turned', async () => {
    const at = place(eq);
    await fxCall('edit', 'showPanelBusFxEditor', [0], at);
    const open = openFxEditor();
    await Promise.all(['lowGainDb', 'midGainDb', 'highGainDb'].map((key) => open?.set(key, -24)));
    expect(at.chain()[0].params).toEqual({ lowGainDb: -24, midGainDb: -24, highGainDb: -24 });
  });

  it('keeps every effect that was added, and says where each went', async () => {
    const at = place([]);
    const added = await Promise.all(['web-eq-3band', 'web-reverb'].map((id) => fxCall('load', 'loadPanelBusFx', [id], at)));
    expect(at.chain().map((fx) => fx.pluginId)).toEqual(['web-eq-3band', 'web-reverb']);
    expect(added).toMatchObject([{ index: 0, pluginId: 'web-eq-3band' }, { index: 1, pluginId: 'web-reverb' }]);
  });

  it('a knob of an effect that has just been removed changes nothing', async () => {
    const at = place(eq);
    await fxCall('edit', 'showPanelBusFxEditor', [0], at);
    const open = openFxEditor();
    const [, set] = await Promise.all([fxCall('remove', 'removePanelBusFx', [0], at), open?.set('lowGainDb', -24)]);
    expect([set, at.chain()]).toEqual([false, []]);
  });

  it('puts the new effect in the place of an older one under open controls, which stay open through Undo', async () => {
    const at = place([...eq, ...eq]);
    await fxCall('edit', 'showPanelBusFxEditor', [1], at);
    const editor = openFxEditor()!;
    expect(editor.bpm()).toBe(96);
    expect(await editor.renew()).toBe(true);
    expect(at.chain().map((fx) => fx.pluginId)).toEqual(['web-eq-3band', 'web-equalizer']);
    expect(editor.read()?.pluginId).toBe('web-equalizer');
    expect(await editor.set('midHz', 500)).toBe(true);
    expect(at.chain()[1].params.midHz).toBe(500);
    expect(await editor.renew()).toBe(false);
    await at.save(() => [...eq, ...eq], 'Undo'); // as Undo does
    expect(editor.read()?.pluginId).toBe('web-eq-3band');
    await at.save(() => [eq[0], (addPanelFx([], 'web-drive') as PanelFx[])[0]], 'Undo');
    expect(editor.read()).toBeNull();
  });
});
