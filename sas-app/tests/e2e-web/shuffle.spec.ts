import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import type { Page } from '@playwright/test';
import type { BrowserPluginTrack } from '../../src/renderer/services/browserPluginState';
import { apiReady, project, type Studio } from '../flows/studio-page';
import { assertNoErrorBoundary, createTrackPart, launchStudio, still, studioStarted } from './helpers/studio-harness';

// Every press of Shuffle changes the sound, also right after the panel was loaded again. The Web flutes are the hard
// case: the category holds two sounds, so a Shuffle that may pick the one playing fails one press in two.
const PANELS = [
  { panel: 'instruments', plugin: '@signalsandsorcery/instrument-generator', prompt: 'Gentle flute melody' },
  { panel: 'drums', plugin: '@signalsandsorcery/drum-generator', prompt: 'Punchy kick drum on beats one and three' },
  { panel: 'synths', plugin: '@signalsandsorcery/synth-generator', prompt: 'Analog lead' },
];
const PRESSES = 6;

const open = async (page: Page, panel: string) => {
  const section = page.getByTestId('accordion-section-' + panel);
  const header = section.locator('[aria-expanded]').first();
  if (await header.getAttribute('aria-expanded') === 'false') await header.click();
  return section;
};

const sound = (page: Page, plugin: string) => page.evaluate(async plugin => {
  type Api = { projectBinding: { getTracks(): Promise<{ tracks: BrowserPluginTrack[] }> } };
  const { tracks } = await (window as unknown as { electronAPI: Api }).electronAPI.projectBinding.getTracks();
  return tracks.find(track => track.pluginId === plugin)?.meta?.presetId ?? null;
}, plugin);

async function everyPressChangesTheSound(page: Page, panel: string, plugin: string, when: string) {
  const shuffle = (await open(page, panel)).getByTestId('sdk-shuffle-button').first();
  await expect.poll(() => sound(page, plugin), { timeout: 15000, message: `${panel} has a sound ${when}` }).toBeTruthy();
  await expect(shuffle).toBeEnabled({ timeout: 15000 });
  await still(shuffle);
  let before = await sound(page, plugin);
  for (let press = 1; press <= PRESSES; press++) {
    await shuffle.click();
    await expect.poll(() => sound(page, plugin), { timeout: 5000, message: `${panel}, press ${press} ${when}` })
      .not.toBe(before);
    before = await sound(page, plugin);
  }
}

for (const { panel, plugin, prompt } of PANELS) {
  test(`Shuffle in ${panel}: every press changes the sound, also after a reload @web`, async ({ page }) => {
    const errors = await launchStudio(page, { e2eTestMode: true });
    await page.getByTestId('contract-description-input').fill('4 bars minor funk 120 bpm');
    await page.getByTestId('contract-description-submit').click();
    await expect(page.getByTestId('chord-display')).toBeVisible({ timeout: 30000 });

    const section = await open(page, panel);
    await section.getByRole('button', { name: /^add\b/i }).first().click();
    const create = section.getByRole('button', { name: /^(create|generate)$/i }).first();
    await createTrackPart(page, section.locator('textarea:visible,input[placeholder*="Describe"]:visible').first(), create, prompt);
    await everyPressChangesTheSound(page, panel, plugin, 'after Create');

    const { id } = await project(page);
    await page.reload();
    await studioStarted(page);
    await apiReady(page);
    await expect.poll(() => page.evaluate(async () => {
      const reply = await (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject();
      return reply.success ? reply.project.id : null;
    }), 'The same project is open again').toBe(id);
    await everyPressChangesTheSound(page, panel, plugin, 'after the reload');
    await assertNoErrorBoundary(page);
    await errors.assertClean();
  });
}

for (const { panel, plugin, prompt } of PANELS) {
  test(`Undo after a Shuffle in ${panel}: the sound before it comes back and stays @web`, async ({ page }) => {
    const errors = await launchStudio(page, { e2eTestMode: true });
    await page.getByTestId('contract-description-input').fill('4 bars minor funk 120 bpm');
    await page.getByTestId('contract-description-submit').click();
    await expect(page.getByTestId('chord-display')).toBeVisible({ timeout: 30000 });
    const section = await open(page, panel);
    await section.getByRole('button', { name: /^add\b/i }).first().click();
    const create = section.getByRole('button', { name: /^(create|generate)$/i }).first();
    await createTrackPart(page, section.locator('textarea:visible,input[placeholder*="Describe"]:visible').first(), create, prompt);

    const shuffle = section.getByTestId('sdk-shuffle-button').first();
    await expect.poll(() => sound(page, plugin), { timeout: 15000 }).toBeTruthy();
    await expect(shuffle).toBeEnabled({ timeout: 15000 });
    await still(shuffle);
    const before = await sound(page, plugin);
    await shuffle.click();
    await expect.poll(() => sound(page, plugin)).not.toBe(before);
    const after = await sound(page, plugin);
    // The panel saves its sound history a moment later. Undo must hold against it.
    await still(shuffle);

    const step = (direction: 'undo' | 'redo') => page.evaluate(d =>
      (window as unknown as { electronAPI: { undo: Record<string, () => Promise<{ label?: string }>> } }).electronAPI.undo[d](), direction);
    for (const [direction, expected] of [['undo', before], ['redo', after], ['undo', before]] as const) {
      expect(await step(direction)).toMatchObject({ label: 'Change sound' });
      // The panel loads its rows again and replays the sound it remembers: give it the time to be wrong.
      await page.waitForTimeout(1500);
      expect(await sound(page, plugin), direction).toBe(expected);
    }
    await assertNoErrorBoundary(page);
    await errors.assertClean();
  });
}
