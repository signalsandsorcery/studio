import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { isolatedWithPlugins } from './isolated-profile';
import { arrangeSong } from './arranged';
import { compose, heard, PARTS, play, reopen, tool } from './tones';

/**
 * The agent's effect tools on Desktop, on a track and on a panel's bus, heard at the master output. Every hosted effect
 * has a Dry and a Wet level, so any one installed effect will do: with both down it is silence. STUDIO_PLUGIN_FLOWS=1.
 */

type Effect = { pluginId: string; name: string };
type Plugin = { index: number; name: string; enabled: boolean };
type Knob = { index: number; name: string; currentValue: number };

/** An effect whose sound is not silence and not far louder than what goes in. */
async function installed(page: Page): Promise<Effect> {
  let found: Effect | undefined;
  await expect.poll(async () => {
    found = ((await tool(page, 'list_effects', {})).effects as Effect[]).find(({ name }) => name === 'Surge XT Effects');
    return found?.name;
  }, { timeout: 60_000, message: 'the effect these tests use is installed' }).toBe('Surge XT Effects');
  return found!;
}

test.describe('Effect tools in a disposable desktop profile', () => {
  test.skip(!isolatedWithPlugins, 'Dedicated isolated native runner with a plug-in scan required');
  test.setTimeout(175_000);

  for (const [what, place] of [['a track', { track: 'synth' }], ["a panel's bus", { panel: 'synths' }]] as const) {
    test(`an effect on ${what} is added, turned down, bypassed, moved and removed by tools, heard and kept`, async ({ page }, info) => {
      const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
      const { pluginId, name } = await installed(page);
      const run = (action: string, params: Record<string, unknown> = {}) => tool(page, action, { ...place, ...params });
      const effects = async () => ((await run('fx_list_plugins')).plugins as Plugin[]).filter(plugin => plugin.name === name).map(({ index, enabled }) => ({ index, enabled }));
      const knobs = async (pluginIndex: number) => ((await run('fx_list_params', { pluginIndex })).parameters as Knob[]).slice(0, 2).map(knob => [knob.name, knob.currentValue]);
      const level = async () => (await heard(page)).level;
      await play(page);
      const plain = await level();
      expect(plain, 'the tone is heard').toBeGreaterThan(-40);

      const slot = Number((await run('fx_add_plugin', { pluginId })).pluginIndex);
      expect(await effects()).toEqual([{ index: slot, enabled: true }]);
      expect(await level(), 'heard through the effect').toBeGreaterThan(plain - 6);
      expect((await knobs(slot)).map(([knob]) => knob)).toEqual(['Dry Level', 'Wet Level']);
      for (const paramIndex of [0, 1]) await run('fx_set_param', { pluginIndex: slot, paramIndex, value: 0 });
      expect(await level(), 'both its levels down: silence').toBeLessThan(-90);
      await run('fx_set_bypass', { pluginIndex: slot, bypass: true });
      expect(await level(), 'bypassed: the plain tone').toBeCloseTo(plain, 0);
      await run('fx_set_bypass', { pluginIndex: slot, bypass: false });
      expect(await level(), 'back on').toBeLessThan(-90);

      await play(page); await reopen(page, sceneId); await play(page);
      expect(await effects(), 'saved').toEqual([{ index: slot, enabled: true }]);
      expect(await level(), 'its knobs are saved').toBeLessThan(-90);

      // A second one in front, with its knobs as they come; then it goes behind the silent one, and the silent one goes.
      await run('fx_add_plugin', { pluginId, index: slot });
      expect([await knobs(slot), await knobs(slot + 1)]).toEqual([[['Dry Level', 0], ['Wet Level', 1]], [['Dry Level', 0], ['Wet Level', 0]]]);
      await run('fx_move_plugin', { fromIndex: slot, toIndex: slot + 1 });
      expect([await knobs(slot), await knobs(slot + 1)], 'moved').toEqual([[['Dry Level', 0], ['Wet Level', 0]], [['Dry Level', 0], ['Wet Level', 1]]]);
      await run('fx_remove_plugin', { pluginIndex: slot });
      expect(await effects()).toEqual([{ index: slot, enabled: true }]);
      expect(await level(), 'the silent one is gone').toBeGreaterThan(plain - 6);
    });
  }

  test('an effect named by its words is turned down, bypassed and removed, on a track and on a bus', async ({ page }, info) => {
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const { pluginId, name } = await installed(page);
    const level = async () => (await heard(page)).level;
    await play(page);
    const plain = await level();
    await tool(page, 'fx_add_plugin', { track: 'synth', pluginId });
    const named = { track: 'synth', fx: 'Surge' };
    await tool(page, 'dsl_fx_set_param', { ...named, paramName: 'Wet Level', value: 0 });
    expect(await level(), 'its wet level down').toBeLessThan(-90);
    await tool(page, 'dsl_fx_set_bypass', { ...named, bypassed: true });
    expect(await level(), 'bypassed').toBeCloseTo(plain, 0);
    await tool(page, 'dsl_fx_set_bypass', { ...named, bypassed: false });
    expect(await level(), 'back on').toBeLessThan(-90);
    await tool(page, 'dsl_fx_remove', named);
    expect(await level(), 'removed').toBeCloseTo(plain, 0);

    const bus = (action: string, more: Record<string, unknown> = {}) => tool(page, 'dsl_bus_set_fx', { panel: 'synths', action, ...more });
    await bus('add', { fx: name });
    for (const paramIndex of [0, 1]) await tool(page, 'fx_set_param', { panel: 'synths', pluginIndex: 0, paramIndex, value: 0 });
    expect(await level(), 'the bus effect is silence').toBeLessThan(-90);
    await bus('bypass', { fx: name });
    expect(await level(), 'the bus effect bypassed').toBeCloseTo(plain, 0);
    await bus('enable', { fx: name });
    expect(await level(), 'and back on').toBeLessThan(-90);
    await bus('remove', { fx: name });
    expect(await level(), 'and removed').toBeCloseTo(plain, 0);
  });

  test('an effect changed under the running song of the open arranger is heard', async ({ page }, info) => {
    await arrangeSong(page, name => info.outputPath(name), ['A'], 'tool');
    const { pluginId } = await installed(page);
    const loudest = () => page.evaluate(async () => {
      const { masterMonitor } = (window as unknown as { electronAPI: { masterMonitor: { getLevels(): Promise<{ leftDb: number }> } } }).electronAPI;
      await new Promise(next => setTimeout(next, 2500));
      let level = -120;
      for (const end = performance.now() + 2500; performance.now() < end; await new Promise(next => setTimeout(next, 20))) level = Math.max(level, (await masterMonitor.getLevels()).leftDb);
      return level;
    });
    await page.getByTestId('arrangement-play').click();
    await tool(page, 'arrangement_loop_instance', { index: 0 });
    const plain = await loudest();
    expect(plain, 'the song is heard').toBeGreaterThan(-40);
    const place = { track: 'A' };
    const pluginIndex = Number((await tool(page, 'fx_add_plugin', { ...place, pluginId })).pluginIndex);
    expect(await loudest(), 'heard through the effect').toBeGreaterThan(plain - 6);
    for (const paramIndex of [0, 1]) await tool(page, 'fx_set_param', { ...place, pluginIndex, paramIndex, value: 0 });
    expect(await loudest(), 'both its levels down').toBeLessThan(-90);
    await tool(page, 'fx_remove_plugin', { ...place, pluginIndex });
    expect(await loudest(), 'removed').toBeCloseTo(plain, 0);
  });
});
