/** My sounds, by hand: a sound saved from one track is there in another project after a reload, and goes on its track. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import type { Page } from '@playwright/test';
import { apiReady, openPanel, SYNTH, type Studio } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { still } from './helpers/studio-harness';

const sound = (page: Page, id: string) => page.evaluate(async ({ plugin, id }) => {
  const answer = await (window as unknown as Studio).electronAPI.pluginHost.invoke(plugin, 'getTrackSound', [id]);
  return (answer as { label: string } | null)?.label ?? null;
}, { plugin: SYNTH, id });

/** A new project with one synth track that has notes, its Import tab open. */
async function withTrack(page: Page, name: string) {
  const web = await openNewProject(page, name);
  const { id } = await web.plugin<{ id: string }>('createTrack', [{ name: 'Lead', role: 'lead' }]);
  await web.plugin('writeMidiClip', [id, { startTime: 0, endTime: 8, tempo: 120, notes: [{ pitch: 60, startBeat: 0, durationBeats: 4, velocity: 100 }] }]);
  const row = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${id}"]`);
  await openPanel(page, 'synths');
  await expect(row).toBeVisible();
  return { id, row };
}

test('saved-sounds: a sound is saved by name, put on a track of another project, undone, renamed and deleted @web', async ({ page }) => {
  const first = await withTrack(page, 'One');
  const plain = await sound(page, first.id);
  const shuffle = first.row.getByTestId('sdk-shuffle-button');
  await still(shuffle);
  await shuffle.click();
  await expect.poll(() => sound(page, first.id)).not.toBe(plain);
  const kept = await sound(page, first.id);
  await first.row.getByTestId('sdk-plugin-button').click();
  await first.row.getByTestId('sdk-save-sound').click();
  await page.keyboard.type('My air');
  await page.keyboard.press('Enter');
  await expect(first.row.getByTestId('sdk-save-sound-form')).toHaveCount(0);

  await page.reload();
  await apiReady(page);
  const { id, row } = await withTrack(page, 'Two');
  const before = await sound(page, id);
  expect(before).not.toBe(kept);
  await row.getByTestId('sdk-plugin-button').click();
  await row.getByTestId('sdk-drawer-tab-import').click();
  await expect(row.getByTestId('sdk-my-sound-apply')).toHaveText('My air');
  await row.getByTestId('sdk-my-sound-apply').click();
  await expect.poll(() => sound(page, id), 'the saved sound').toBe(kept);
  await page.evaluate(() => (window as unknown as { electronAPI: { undo: { undo(): Promise<unknown> } } }).electronAPI.undo.undo());
  await expect.poll(() => sound(page, id), 'undone').toBe(before);

  await row.getByTestId('sdk-my-sound-more').click();
  await row.getByTestId('sdk-my-sound-menu-rename').click();
  await page.keyboard.type('My wind');
  await page.keyboard.press('Enter');
  await expect(row.getByTestId('sdk-my-sound-apply')).toHaveText('My wind');
  await row.getByTestId('sdk-my-sound-more').click();
  await row.getByTestId('sdk-my-sound-menu-delete').click();
  await row.getByTestId('sdk-my-sound-delete-ok').click();
  await expect(row.getByTestId('sdk-my-sounds-empty')).toBeVisible();
});
