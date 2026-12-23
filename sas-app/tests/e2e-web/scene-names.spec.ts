/** Scene names, on the real page: what the list shows is what the song holds, through Undo and a reload. */
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { openPanel } from '../flows/studio-page';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

type Api = {
  engineState: { getState: () => Promise<{ scenes: Array<{ name: string; color: string }> }> };
  projectBinding: { createScene: (name: string, color: string) => Promise<unknown> };
};

test('a cleared scene name becomes the default one, on screen and in the song, and Undo brings the old one back @web', async ({ page }) => {
  await bootstrapWorkstation(page);
  await openPanel(page, 'scenes');
  const box = page.getByPlaceholder('Scene Name').first();
  const saved = () => page.evaluate(async () => (await (window as unknown as { electronAPI: Api }).electronAPI.engineState.getState()).scenes[0].name);
  const both = async (name: string) => {
    await expect(box).toHaveValue(name);
    await expect.poll(saved).toBe(name);
  };
  const rename = async (name: string) => { await box.fill(name); await box.press('Enter'); };

  await rename('Intro');
  await both('Intro');
  await rename('');
  await both('Scene 1');
  // Again, when it has the default name already.
  await rename('');
  await both('Scene 1');
  await page.keyboard.press('ControlOrMeta+z');
  await both('Intro');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await both('Scene 1');
  await page.keyboard.press('ControlOrMeta+z');
  await both('Intro');
  await page.reload();
  await both('Intro');
});

test('a scene keeps the colour it was made with @web', async ({ page }) => {
  await bootstrapWorkstation(page);
  const colours = () => page.evaluate(async () => (await (window as unknown as { electronAPI: Api }).electronAPI.engineState.getState()).scenes.map((s) => s.color));
  await page.evaluate(() => (window as unknown as { electronAPI: Api }).electronAPI.projectBinding.createScene('Red', '#ff0000'));
  await expect.poll(colours).toEqual(['#3B82F6', '#ff0000']);
  await page.reload();
  await page.getByPlaceholder('Scene Name').first().waitFor({ state: 'attached' });
  await expect.poll(colours).toEqual(['#3B82F6', '#ff0000']);
});
