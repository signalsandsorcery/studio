import { cpSync, existsSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Locator, Page } from '@playwright/test';
import { openPanel } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { engine } from './engine-call';
import { isolatedWithPlugins } from './isolated-profile';
import { windowsOf } from './plugins';
import { compose, heard, PARTS, play, readWav, reopen, tool } from './tones';

/**
 * A plug-in effect by hand on a track, on a panel's bus and on the Master: found, added, bypassed, moved, removed, heard
 * and kept. It scans the plug-ins of the computer it runs on, so it runs only where STUDIO_PLUGIN_FLOWS=1 asks for that.
 * STUDIO_TEST_EFFECT names another effect: one that is silent with its first two knobs (or its only one) at nought.
 * STUDIO_NEW_PLUGIN (a bundle) and STUDIO_PLUGIN_FOLDER (a folder the engine scans and this test may write in) let it
 * install a plug-in while Studio is open.
 */

const NAME = process.env.STUDIO_TEST_EFFECT ?? 'Surge XT Effects';
type Knob = { currentValue: number };

/** The chips of a chain, in the order of the signal. */
const chips = (place: Locator, kind: string): Locator => place.locator(`[data-testid^="${kind}-fx-chip-"]`);
const press = (chip: Locator, what: string): Promise<void> => chip.locator(`[data-testid*="-fx-${what}-"]`).click();

/** Looks for the effect by its name and adds it with its button. */
async function add(place: Locator, kind: string): Promise<void> {
  const pick = place.locator(`[data-testid^="${kind}-fx-pick-"]`);
  await expect(pick.filter({ hasText: NAME }).first()).toBeVisible({ timeout: 60_000 });
  const search = place.getByPlaceholder('Search FX...');
  await search.fill('no plug-in is called this');
  await expect(pick).toHaveCount(0);
  await expect(place.getByText('No matches')).toBeVisible();
  await search.fill(NAME.toLowerCase());
  await expect(pick.first()).toContainText(NAME);
  const before = await chips(place, kind).count();
  await pick.first().click();
  await expect(chips(place, kind)).toHaveCount(before + 1, { timeout: 30_000 });
}

test.describe('Effects by hand in a disposable desktop profile', () => {
  test.skip(!isolatedWithPlugins, 'Dedicated isolated native runner with a plug-in scan required');
  test.setTimeout(175_000);

  for (const [what, kind, params] of [['a track', 'track', { track: 'synth' }], ["a panel's bus", 'bus', { panel: 'synths' }]] as const) {
    test(`an effect on ${what} is found, added, bypassed, moved and removed with the mouse, heard and kept`, async ({ page }, info) => {
      const { sceneId } = await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
      const place = page.getByTestId('accordion-section-synths');
      const open = async (): Promise<void> => {
        await openPanel(page, 'synths');
        // A track's drawer stays open when the song is opened again.
        if (kind === 'track' && !await place.getByTestId('track-fx-add-button').isVisible()) await place.getByTestId('sdk-track-row-wrapper').getByTestId('sdk-fx-button').first().click();
        await expect(place.getByTestId(`${kind}-fx-add-button`)).toBeVisible();
      };
      const slots = async (): Promise<number[]> => ((await tool(page, 'fx_list_plugins', params)).plugins as { index: number; name: string }[]).filter(({ name }) => name === NAME).map(({ index }) => index);
      /** The first two knobs of each effect, in the order of the signal: the Dry and the Wet level of Surge's. */
      const levels = async (): Promise<number[][]> => {
        const all: number[][] = [];
        for (const pluginIndex of await slots()) all.push(((await tool(page, 'fx_list_params', { ...params, pluginIndex })).parameters as Knob[]).slice(0, 2).map(({ currentValue }) => currentValue));
        return all;
      };
      const level = async (): Promise<number> => (await heard(page)).level;

      await open();
      await play(page);
      const plain = await level();
      expect(plain, 'the tone is heard').toBeGreaterThan(-40);
      if (kind === 'bus') await place.getByTestId('bus-fx-add-button').click(); // a track's list is open from the start
      await add(place, kind);
      expect(await level(), 'heard through the effect').toBeGreaterThan(plain - 6);
      const [slot] = await slots(), [fresh] = await levels(), nought = fresh!.map(() => 0);
      expect(fresh).not.toEqual(nought);
      for (const paramIndex of nought.keys()) await tool(page, 'fx_set_param', { ...params, pluginIndex: slot, paramIndex, value: 0 });
      expect(await level(), 'its knobs at nought: silence').toBeLessThan(-90);
      await press(chips(place, kind), 'toggle');
      await expect(chips(place, kind)).toHaveAttribute('title', /bypassed/);
      expect(await level(), 'bypassed: the plain tone').toBeCloseTo(plain, 0);
      await press(chips(place, kind), 'toggle');
      await expect(chips(place, kind)).not.toHaveAttribute('title', /bypassed/);
      expect(await level(), 'back on').toBeLessThan(-90);

      // A second one comes behind it; dragged onto the first, it is in front.
      await add(place, kind);
      await expect.poll(levels).toEqual([nought, fresh]);
      await chips(place, kind).nth(1).dragTo(chips(place, kind).nth(0));
      await expect.poll(levels, 'moved').toEqual([fresh, nought]);

      await play(page);
      await reopen(page, sceneId);
      await open();
      await expect(chips(place, kind)).toHaveCount(2);
      expect(await levels(), 'saved in this order').toEqual([fresh, nought]);
      await play(page);
      expect(await level(), 'the second one is silent').toBeLessThan(-90);

      await press(chips(place, kind).nth(1), 'remove');
      await expect(chips(place, kind)).toHaveCount(1);
      expect(await level(), 'the silent one is gone').toBeGreaterThan(plain - 6);
      await page.getByTitle(/^Undo/).first().click();
      await expect(chips(place, kind), 'Undo brings it back').toHaveCount(2);
      expect(await levels()).toEqual([fresh, nought]);
      expect(await level(), 'and it is silent again').toBeLessThan(-90);
    });
  }

  test('effects on the Master are for listening only: added, bypassed, moved and removed with the mouse, kept for the next start, and not in the render', async ({ page }, info) => {
    const { sceneId } = await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
    const drawer = page.getByTestId('master-fx-drawer');
    const open = async (page: Page): Promise<void> => {
      await page.getByTestId('master-fx-toggle').click();
      await expect(drawer).toBeVisible();
    };
    const rendered = async (): Promise<number> => {
      const { audio } = await tool(page, 'sas_render_preview', { sceneId, refresh: true, nonce: Math.random() });
      return readWav(fileURLToPath((audio as { url: string }).url)).left.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
    };
    await open(page);
    await expect(chips(drawer, 'master')).toHaveCount(0);
    const before = await rendered();
    expect(before, 'the tone is in the render').toBeGreaterThan(0.01);
    await add(drawer, 'master');
    await add(drawer, 'master');
    await press(chips(drawer, 'master').nth(1), 'bypass');
    await expect(chips(drawer, 'master').nth(1)).toHaveAttribute('title', /bypassed/);
    await chips(drawer, 'master').nth(1).dragTo(chips(drawer, 'master').nth(0));
    await expect(chips(drawer, 'master').nth(0), 'moved to the front').toHaveAttribute('title', /bypassed/);
    await expect(chips(drawer, 'master').nth(1)).not.toHaveAttribute('title', /bypassed/);
    expect(await rendered(), 'the render is as it was').toBeCloseTo(before, 3);
    await play(page);
    expect((await heard(page)).level, 'it plays through them').toBeGreaterThan(-40);

    // They belong to this computer, not to the song: another song has them too.
    await compose(page, (name) => info.outputPath(name), []);
    await open(page);
    await expect(chips(drawer, 'master')).toHaveCount(2);
    await expect(chips(drawer, 'master').nth(0)).toHaveAttribute('title', /bypassed/);
    for (const left of [1, 0]) {
      await press(chips(drawer, 'master').first(), 'remove');
      await expect(chips(drawer, 'master')).toHaveCount(left);
    }
    await expect(page.getByTestId('master-fx-error')).toHaveCount(0);
  });

  test('on the Master, Refresh finds a plug-in that was installed just now, and the name of an effect opens its window', async ({ page }, info) => {
    test.skip(process.platform === 'win32', 'the list of windows is read from macOS or an X server');
    await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
    const drawer = page.getByTestId('master-fx-drawer'), refresh = drawer.getByTestId('master-fx-refresh'), search = drawer.getByTestId('master-fx-search');
    const picks = drawer.locator('[data-testid^="master-fx-pick-"]'), ready = async (): Promise<void> => { await expect(refresh).toBeEnabled({ timeout: 60_000 }); await expect(refresh).toHaveText('Refresh'); };
    await page.getByTestId('master-fx-toggle').click();
    await expect(picks.filter({ hasText: NAME }).first()).toBeVisible({ timeout: 60_000 });
    const names = await picks.allInnerTexts();
    await refresh.click();
    await ready();
    expect(await picks.allInnerTexts(), 'nothing is lost or doubled').toEqual(names);

    const { STUDIO_NEW_PLUGIN: bundle, STUDIO_PLUGIN_FOLDER: folder } = process.env;
    const installed = bundle && folder ? join(folder, basename(bundle)) : null;
    if (installed) expect(existsSync(installed), 'it is not installed yet').toBe(false);
    try {
      let effect = picks.filter({ hasText: NAME }).first();
      if (installed) {
        cpSync(bundle!, installed, { recursive: true });
        await refresh.click();
        await expect(picks, 'the new one is in the list').toHaveCount(names.length + 1, { timeout: 60_000 });
        const fresh = (await picks.allInnerTexts()).find((name) => !names.includes(name))!.split('\n')[0]!;
        await search.fill(fresh);
        effect = picks.filter({ hasText: fresh }).first();
      }
      await effect.click();
      const chip = chips(drawer, 'master');
      await expect(chip).toHaveCount(1, { timeout: 30_000 });
      const { pid } = await engine('plugin.getHostState');
      expect(pid).toBeTruthy();
      expect(windowsOf(pid)).toBe(0);
      await press(chip, 'edit');
      await expect.poll(() => windowsOf(pid), { message: 'its window', timeout: 15_000 }).toBe(1);
      await press(chip, 'edit');
      await page.waitForTimeout(1_000);
      expect(windowsOf(pid), 'still one: the second press shows the same window').toBe(1);
      await press(chip, 'remove');
      await expect(chip).toHaveCount(0);
      await expect.poll(() => windowsOf(pid), 'it closes with its effect').toBe(0);
      await expect(page.getByTestId('master-fx-error')).toHaveCount(0);
    } finally {
      if (installed) rmSync(installed, { recursive: true, force: true });
    }
  });
});
