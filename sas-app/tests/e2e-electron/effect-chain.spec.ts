import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './fixtures/electron-fixture';
import { userDataDirUnder } from '../../src/main/services/core-render-cache';
import { isolatedWithPlugins } from './isolated-profile';
import { compose, heard, PARTS, play, settled, tool } from './tones';

/**
 * Effect chains from the preset map, by command, heard at the master output. A chain file stands for the effect it is
 * named after, so a map of one small file does, which the test writes into its own home. STUDIO_PLUGIN_FLOWS=1.
 */

const EFFECT = 'Surge XT Effects';

test.describe('Effect chains in a disposable desktop profile', () => {
  test.skip(!isolatedWithPlugins, 'Dedicated isolated native runner with a plug-in scan required');
  test.setTimeout(120_000);

  test('a chain is found in the map, put on a track and heard; one for an effect that is not installed changes nothing', async ({ page, electronApp }, info) => {
    const home = await electronApp.evaluate(() => process.env.HOME!);
    const folder = join(userDataDirUnder(home), 'presets/SAS_Preset_Map/FX/Test/Reverb');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${EFFECT}.RfxChain`), 'BYPASS 0 0 0\n');
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await expect.poll(async () => ((await tool(page, 'list_effects', {})).effects as { name: string }[]).some(({ name }) => name === EFFECT), { timeout: 60_000 }).toBe(true);
    const onTrack = async () => ((await tool(page, 'fx_list_plugins', { track: 'synth' })).plugins as { index: number; name: string }[]).filter(({ name }) => name === EFFECT).map(({ index }) => index);
    const level = async () => (await heard(page)).level;

    const { effects } = await tool(page, 'dsl_get_preset_categories', {}) as { effects: { category: string; path: string }[] };
    expect(effects).toEqual([{ category: 'Reverb', path: folder }]);
    const { filePath } = await tool(page, 'dsl_get_random_fx_chain', { categoryPath: effects[0]!.path }) as { filePath: string };
    await play(page);
    const plain = await level();
    expect(plain, 'the tone is heard').toBeGreaterThan(-40);

    await settled(page, 'dsl_load_fx_chain', { track: 'synth', chainPath: filePath });
    const [slot] = await onTrack();
    expect(await onTrack()).toEqual([slot]);
    for (const paramIndex of [0, 1]) await tool(page, 'fx_set_param', { track: 'synth', pluginIndex: slot, paramIndex, value: 0 });
    expect(await level(), 'the tone goes through it: both its levels down is silence').toBeLessThan(-90);

    const missing = join(folder, 'No Such Effect.RfxChain');
    writeFileSync(missing, '');
    await expect(settled(page, 'dsl_load_fx_chain', { track: 'synth', chainPath: missing, clearExisting: true })).rejects.toThrow(/'No Such Effect' isn't available.*nothing was removed/);
    expect(await onTrack(), 'nothing was taken away for it').toEqual([slot]);

    await settled(page, 'dsl_load_fx_chain', { track: 'synth', chainPath: filePath, clearExisting: true });
    expect(await onTrack(), 'one new one in place of the silent one').toHaveLength(1);
    expect(await level(), 'with its levels as they come').toBeGreaterThan(plain - 6);
  });
});
