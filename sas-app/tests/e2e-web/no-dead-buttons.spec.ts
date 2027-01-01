/** A button that could only answer "use the desktop app" is not on the Web page. */
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';
import { onlyOnDesktop } from './helpers/web-surface';

test('the page offers no Ableton export, which Web cannot do @web', async ({ page }) => {
  await bootstrapWorkstation(page);
  const scenes = page.getByTestId('accordion-header-scenes');
  if ((await scenes.getAttribute('aria-expanded')) !== 'true') await scenes.click();
  // The scene's other buttons are there, and so is each panel's own Add.
  await expect(page.getByTestId('vertical-scene-nav-duplicate-btn').first()).toBeVisible();
  for (const add of ['add-drum-track-button', 'add-synth-track-button']) {
    await expect(page.getByTestId(add).first()).toBeVisible();
  }
  await expect(page.locator('[data-testid*="-export-ableton-btn-"]')).toHaveCount(0);
});

test('an empty loop library offers loop files from disk and no download @web', async ({ page }) => {
  onlyOnDesktop('The Loops panel', 'by-hand.spec.ts');
  await bootstrapWorkstation(page);
  // Loops can be added once the scene is described.
  await page.evaluate(async () => {
    const api = window.electronAPI;
    const scene = (await api.projectBinding.getCurrentProject()).project!.activeSceneId!;
    await api.projectBinding.saveSceneContractPrompt(scene, 'warm lofi');
  });
  const library = page.getByTestId('add-sample-button');
  await expect(library).not.toHaveAttribute('title', /no chord progression yet/);
  await library.click();
  await expect(page.getByText('Your library is empty: add loop files with From disk.')).toBeVisible();
  await expect(page.getByTestId('import-sample-button')).toBeVisible();
  await expect(page.getByTestId('download-factory-library-text-button')).toHaveCount(0);
});

test('Settings and Switch Project offer no plug-in install, sample backup or pack download @web', async ({ page }) => {
  await bootstrapWorkstation(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
  await page.getByRole('button', { name: 'Manage Plugins' }).click();
  // The built-in panels are still listed there.
  await expect(page.getByRole('heading', { name: 'Plugins', exact: true })).toBeVisible();
  for (const id of ['plugin-add-button', 'plugin-refresh-button', 'plugin-open-folder-button']) await expect(page.getByTestId(id)).toHaveCount(0);
  // The musician's own packs are listed; their backup is Desktop's.
  await page.getByRole('button', { name: 'Sample Library' }).click();
  await expect(page.getByText('Your samples are kept in this browser')).toBeVisible();
  await expect(page.getByRole('button', { name: /Back Up My Samples|Restore/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close', exact: true }).first().click();

  await page.getByTitle('Project options').click();
  await page.getByTestId('project-menu-open').click();
  await expect(page.getByText('Select a different project to open.')).toBeVisible();
  await expect(page.getByRole('button', { name: /Install sample packs/ })).toHaveCount(0);
});
