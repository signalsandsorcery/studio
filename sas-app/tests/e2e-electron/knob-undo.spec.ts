import { expect, test } from './fixtures/electron-fixture';
import { SYNTH } from '../flows/studio-page';
import { isolatedWithPlugins } from './isolated-profile';
import { compose, panel, tool } from './tones';

test.describe('A turned knob of a plug-in in a disposable desktop profile', () => {
  test.skip(!isolatedWithPlugins, 'Dedicated isolated native runner with a plug-in scan required');
  test.setTimeout(120_000);

  test('is an Undo step of its own, called by its name, and the plug-in stays', async ({ page }) => {
    await expect.poll(async () => ((await tool(page, 'list_instruments', { nonce: Math.random() })).instruments as { name: string }[]).map(({ name }) => name), { timeout: 60_000 }).toContain('Surge XT');
    const { sceneId } = await compose(page, name => name, []);
    const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Lead', role: 'lead' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'loadSynthPlugin', id, 'Surge XT');
    type Knob = { name: string; index: number; currentValue: number };
    const knobs = async () => (await tool(page, 'fx_list_params', { track: 'Lead', pluginIndex: 0, nonce: Math.random() })).parameters as Knob[];
    const before = await knobs();
    const one = before.find(({ name }) => /cutoff/i.test(name))!, two = before.find(({ name }) => /resonance/i.test(name))!;
    const value = async (index: number) => (await knobs()).find(knob => knob.index === index)!.currentValue;
    const set = (index: number, to: number) => tool(page, 'fx_set_param', { track: 'Lead', pluginIndex: 0, paramIndex: index, value: to, nonce: Math.random() });
    const press = async (way: 'undo' | 'redo') => (await page.evaluate(w => (window as unknown as { electronAPI: { undo: Record<string, () => Promise<{ ok: boolean; label?: string }>> } }).electronAPI.undo[w]!(), way)).label;

    await set(one.index, 0.2);
    await page.waitForTimeout(800);
    for (const to of [0.5, 0.6, 0.7]) await set(two.index, to); // one movement
    await page.waitForTimeout(800);
    expect(await press('undo')).toBe(`${two.name} on Lead`);
    await expect.poll(() => value(two.index)).toBeCloseTo(two.currentValue, 2);
    expect(await value(one.index)).toBeCloseTo(0.2, 2);
    expect(await press('undo')).toBe(`${one.name} on Lead`);
    await expect.poll(() => value(one.index)).toBeCloseTo(one.currentValue, 2);
    expect(await press('redo')).toBe(`${one.name} on Lead`);
    await expect.poll(() => value(one.index)).toBeCloseTo(0.2, 2);
    await set(two.index, 0.9); // taken back before its step was made
    expect(await press('undo')).toBe(`${two.name} on Lead`);
    await expect.poll(() => value(two.index)).toBeCloseTo(two.currentValue, 2);
    expect(((await tool(page, 'sas_inspect_scene', { sceneId, nonce: 1 })).tracks as { name: string }[]).map(({ name }) => name)).toEqual(['Lead']);
  });
});
