import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import type { Page } from '@playwright/test';
import { apiReady, openPanel, SYNTH, type Studio } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { still } from './helpers/studio-harness';

/** The sound the synth track has, as the panel host names it. */
const sound = (page: Page, id: string) => page.evaluate(async ({ plugin, id }) => {
  const answer = await (window as unknown as Studio).electronAPI.pluginHost.invoke(plugin, 'getTrackSound', [id]);
  return (answer as { label: string } | null)?.label ?? null;
}, { plugin: SYNTH, id });

test('sound-history: a sound from before Shuffle is put back from the History tab, and Undo takes that back @web', async ({ page }) => {
  const web = await openNewProject(page, 'Sounds');
  const { id } = await web.plugin<{ id: string }>('createTrack', [{ name: 'Lead', role: 'lead' }]);
  // Shuffle opens once the track has notes.
  await web.plugin('writeMidiClip', [id, { startTime: 0, endTime: 8, tempo: 120, notes: [{ pitch: 60, startBeat: 0, durationBeats: 4, velocity: 100 }] }]);
  const row = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${id}"]`);
  await openPanel(page, 'synths');
  await expect(row).toBeVisible();
  const first = await sound(page, id);
  expect(first).toBeTruthy();

  const shuffle = row.getByTestId('sdk-shuffle-button');
  await still(shuffle);
  await shuffle.click();
  await expect.poll(() => sound(page, id), 'Shuffle changes the sound').not.toBe(first);
  const second = await sound(page, id);

  /** The History tab's entries, newest first. */
  const history = async () => {
    if (!await row.getByTestId('sdk-track-drawer').isVisible()) await row.getByTestId('sdk-plugin-button').click();
    await row.getByTestId('sdk-drawer-tab-history').click();
    return row.getByTestId('sdk-history-entry');
  };
  await expect(await history(), 'the sound before Shuffle and the one after it').toHaveCount(2);
  await (await history()).last().click();
  await expect.poll(() => sound(page, id), 'the first sound is back').toBe(first);
  await expect((await history()).last()).toHaveAttribute('aria-current', 'true');

  await page.evaluate(() => (window as unknown as { electronAPI: { undo: { undo(): Promise<unknown> } } }).electronAPI.undo.undo());
  await expect.poll(() => sound(page, id), 'Undo takes back the restore').toBe(second);

  await page.reload();
  await apiReady(page);
  await openPanel(page, 'synths');
  await expect(row).toBeVisible();
  expect(await sound(page, id), 'the sound is saved').toBe(second);
  await expect(await history(), 'the history is saved').toHaveCount(2);
});
