import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { apiReady, openPanel, project, SYNTH } from '../flows/studio-page';
import { engine } from './engine-call';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { coreDataDirUnder } from '../../src/main/services/core-render-cache';
import { isolatedWithPlugins } from './isolated-profile';
import { compose, heard, panel, play, reopen, silent, tool } from './tones';

/** The engine's lists of the plug-ins on this computer, in this disposable home: emptied, as if none were installed. */
const emptyTheLists = (): void => {
  const folder = coreDataDirUnder(process.env.HOME!);
  const lists = readdirSync(folder).filter((name) => /^plugin-scan.*\.json$/.test(name));
  expect(lists.length, 'the engine kept its lists').toBeGreaterThan(0);
  for (const name of lists) {
    const list = JSON.parse(readFileSync(join(folder, name), 'utf8')) as Record<string, unknown>;
    for (const [key, value] of Object.entries(list)) {
      if (value && typeof value === 'object') list[key] = Array.isArray(value) ? [] : {};
    }
    writeFileSync(join(folder, name), `${JSON.stringify(list, null, 2)}\n`);
  }
};

test.describe('A song opened on a computer without its plug-ins', () => {
  test.skip(!isolatedWithPlugins, 'A disposable profile that may use installed plug-ins is required');

  test('says by name what is missing and what is not heard, on the row too, and it all comes back once they are found', async ({ page, electronApp }, info) => {
    test.setTimeout(175_000);
    const effects = async () => (await tool(page, 'list_effects', {})).effects as Array<{ name: string; pluginId: string }>;
    await expect.poll(async () => (await effects()).some(({ name }) => name === 'Surge XT Effects'), { timeout: 60_000 }).toBe(true);
    const { sceneId, ids: [tone] } = await compose(page, (name) => info.outputPath(name), [['synth', 480, 0.1]]);
    await tool(page, 'fx_add_plugin', { track: 'synth', pluginId: (await effects()).find(({ name }) => name === 'Surge XT Effects')!.pluginId });
    const { id: hosted } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Hosted', role: 'pads' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'writeMidiClip', hosted, { notes: [{ pitch: 72, startBeat: 0, durationBeats: 16, velocity: 100 }] });
    await panel(page, SYNTH, sceneId, 'loadSynthPlugin', hosted, 'Surge XT');
    const { path } = await project(page) as unknown as { path: string };
    await tool(page, 'project_save', {});

    const close = electronApp.close.bind(electronApp);
    electronApp.close = async () => { await close(); emptyTheLists(); };
    process.env.SAS_TRIAL_NO_CORE_PLUGIN_SCAN = '1'; // the app started again must not look for them
    const { newApp, newPage } = await restartApp(electronApp).finally(() => { delete process.env.SAS_TRIAL_NO_CORE_PLUGIN_SCAN; });
    try {
      await apiReady(newPage);
      if ((await project(newPage).catch(() => null) as { path?: string } | null)?.path === path) await reopen(newPage, sceneId);
      else { await tool(newPage, 'project_open', { path }); await tool(newPage, 'scene_activate', { sceneId }); }
      const toast = (name: string) => newPage.getByRole('status').filter({ hasText: `"${name}" on` }).filter({ hasText: 'Install it and start Studio again' });
      await expect(toast('Surge XT Effects')).toContainText('"Surge XT Effects" on "synth" wasn\'t found on this Mac, so it is bypassed');
      await expect(toast('Surge XT')).toContainText('"Surge XT" on "Hosted" wasn\'t found on this Mac, so its track is silent');

      await openPanel(newPage, 'synths');
      const notice = (id: string) => newPage.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${id}"]`).getByTestId('sdk-track-sound-notice');
      await expect(notice(tone!)).toHaveText('Plugin missing: "Surge XT Effects" wasn\'t found on this Mac: this track is heard without it.');
      await expect(notice(hosted)).toHaveText('Plugin missing: "Surge XT" wasn\'t found on this Mac: this track is silent.');

      // The words are true: the one is heard, the other is not.
      const alone = async (id: string) => { await panel(newPage, SYNTH, sceneId, 'setTrackSolo', id, true); };
      await play(newPage);
      await alone(tone!);
      expect((await heard(newPage)).level).toBeGreaterThan(-40);
      await panel(newPage, SYNTH, sceneId, 'setTrackSolo', tone, false);
      await alone(hosted);
      await silent(newPage, 'the track without its instrument');

      // Installed again and found by the engine's look at the next start; here it is asked to look.
      await engine('plugin.scan', { rescan: true });
      await expect(notice(hosted)).toHaveCount(0, { timeout: 30_000 });
      await expect(notice(tone!)).toHaveCount(0);
      await expect.poll(async () => (await heard(newPage, 0.5)).level, { timeout: 20_000 }).toBeGreaterThan(-50);
    } finally {
      await newApp.close();
    }
  });

  test("an effect on a panel's bus: named while it is missing, the song is heard without it, and it comes back with its knobs", async ({ page, electronApp }, info) => {
    test.setTimeout(150_000);
    const effect = async () => ((await tool(page, 'list_effects', { nonce: Math.random() })).effects as Array<{ name: string; pluginId: string }>).find(({ name }) => name === 'Surge XT Effects');
    await expect.poll(async () => (await effect())?.name, { timeout: 60_000 }).toBe('Surge XT Effects');
    const { sceneId } = await compose(page, (name) => info.outputPath(name), [['synth', 480, 0.1]]);
    const { pluginIndex } = await tool(page, 'fx_add_plugin', { panel: 'synths', pluginId: (await effect())!.pluginId });
    // Its first knob: the two in front of it, Dry and Wet, are the engine's own and stay where they are without it.
    const knob = async (on: typeof page) => ((await tool(on, 'fx_list_params', { panel: 'synths', pluginIndex, nonce: Math.random() })).parameters as Array<{ index: number; name: string; currentValue: number }>)[2];
    const asItComes = (await knob(page))!;
    await tool(page, 'fx_set_param', { panel: 'synths', pluginIndex, paramIndex: asItComes.index, value: asItComes.currentValue < 0.5 ? 1 : 0 });
    const turned = (await knob(page))!;
    expect(turned.currentValue, `${turned.name} was turned`).not.toBeCloseTo(asItComes.currentValue, 1);
    const { path } = await project(page) as unknown as { path: string };
    await tool(page, 'project_save', {});

    const close = electronApp.close.bind(electronApp);
    electronApp.close = async () => { await close(); emptyTheLists(); };
    process.env.SAS_TRIAL_NO_CORE_PLUGIN_SCAN = '1'; // the app started again must not look for them
    const { newApp, newPage } = await restartApp(electronApp).finally(() => { delete process.env.SAS_TRIAL_NO_CORE_PLUGIN_SCAN; });
    try {
      await apiReady(newPage);
      if ((await project(newPage).catch(() => null) as { path?: string } | null)?.path === path) await reopen(newPage, sceneId);
      else { await tool(newPage, 'project_open', { path }); await tool(newPage, 'scene_activate', { sceneId }); }
      await expect(newPage.getByRole('status').filter({ hasText: 'on the Synth bus in' }).filter({ hasText: 'Install it and start Studio again' })).toContainText("wasn't found on this Mac, so it is bypassed");
      await play(newPage);
      expect((await heard(newPage)).level, 'heard without the effect').toBeGreaterThan(-40);
      await engine('plugin.scan', { rescan: true });
      await expect.poll(async () => (await knob(newPage).catch(() => undefined))?.currentValue, { timeout: 30_000, message: 'the effect is back, its knob where it was' }).toBeCloseTo(turned.currentValue, 2);
      expect((await heard(newPage)).level, 'and the song goes on').toBeGreaterThan(-40);
    } finally {
      await newApp.close();
    }
  });
});
