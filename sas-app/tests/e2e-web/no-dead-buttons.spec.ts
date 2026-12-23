/** A button that could only answer "use the desktop app" is not on the Web page. */
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

test('the page offers no scene export or sample folder, which Web cannot do @web', async ({ page }) => {
  await bootstrapWorkstation(page);
  // The scene's other buttons are there, and so is each panel's own Add.
  await expect(page.getByTestId('vertical-scene-nav-duplicate-btn').first()).toBeVisible();
  for (const add of ['add-drum-track-button', 'add-instrument-track-button', 'add-synth-track-button', 'add-bass-track-button']) {
    await expect(page.getByTestId(add).first()).toBeVisible();
  }
  const dead = page.locator(
    '[data-testid*="-export-audio-btn-"], [data-testid*="-export-ableton-btn-"], [data-testid^="import-own-samples-"]',
  );
  await expect(dead).toHaveCount(0);
});

test('an empty loop library offers loop files from disk and no download @web', async ({ page }) => {
  await bootstrapWorkstation(page);
  // Loops can be added once the scene is described.
  await page.evaluate(async () => {
    const api = window.electronAPI;
    const scene = (await api.projectBinding.getCurrentProject()).project!.activeSceneId!;
    await api.projectBinding.saveSceneContractPrompt(scene, 'warm lofi');
  });
  const library = page.getByTestId('add-sample-button');
  await expect(library).not.toHaveAttribute('title', /no contract yet/);
  await library.click();
  await expect(page.getByText('Your library is empty: add loop files with From disk.')).toBeVisible();
  await expect(page.getByTestId('import-sample-button')).toBeVisible();
  await expect(page.getByTestId('download-factory-library-text-button')).toHaveCount(0);
});

test('Settings and Switch Project offer no plug-in install, sample library or pack download @web', async ({ page }) => {
  await bootstrapWorkstation(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
  await page.getByRole('button', { name: 'Manage Plugins' }).click();
  // The built-in panels are still listed there.
  await expect(page.getByRole('heading', { name: 'Plugins', exact: true })).toBeVisible();
  for (const id of ['plugin-add-button', 'plugin-refresh-button', 'plugin-open-folder-button']) await expect(page.getByTestId(id)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sample Library' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close', exact: true }).first().click();

  await page.getByTitle('Project options').click();
  await page.getByRole('button', { name: 'Switch Project...' }).click();
  await expect(page.getByText('Select a different project to open.')).toBeVisible();
  await expect(page.getByRole('button', { name: /Install sample packs/ })).toHaveCount(0);
});
