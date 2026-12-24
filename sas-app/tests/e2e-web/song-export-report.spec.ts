/** The Export button of the Arranger as a musician uses it: nothing changed in the dialog, and what the page then shows. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openNewProject } from './helpers/page-host';

test.skip(process.env.WEB_STUDIO_SAMPLER === '0', 'The sampled sounds are in the engine build only');

/** One bass note over a bar of the scene, and the Arranger with that scene in it. */
async function songInArranger(page: Page, name: string): Promise<void> {
  const { plugin } = await openNewProject(page, name);
  const { id } = await plugin<{ id: string }>('createTrack', [{ name: 'Low' }]);
  await plugin('writeMidiClip', [id, { notes: [{ pitch: 45, velocity: 110, startBeat: 0, durationBeats: 4 }] }]);
  await page.getByRole('button', { name: 'Show arranger' }).click();
  await page.getByTestId('arrangement-start').click();
  await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
}
const openDialog = async (page: Page): Promise<void> => {
  await page.getByRole('button', { name: 'Export…' }).click();
  await expect(page.getByTestId('export-download')).toBeVisible();
  await expect(page.getByTestId('export-destination'), 'a browser chooses the folder').toHaveCount(0);
};

test('export-report: Export with nothing changed gives the Mix and a master, and a report that can be read @web', async ({ page }) => {
  test.setTimeout(120_000);
  await songInArranger(page, 'Plain');
  await openDialog(page);
  await expect(page.getByTestId('export-tail-mode')).toHaveValue('auto');
  const saved = page.waitForEvent('download');
  await page.getByTestId('export-start').click();
  expect((await saved).suggestedFilename()).toBe('Plain Bounce.zip');
  const done = page.getByTestId('export-done');
  await expect(done).toContainText(/Exported 2 files · \d+\.\d s/);
  await expect(page.getByTestId('export-files').getByRole('listitem')).toHaveText([/^mix\s*Mix\s*32f$/, /^master\s*Master\s*24-bit$/]);
  await expect(page.getByTestId('export-failed')).toHaveCount(0);
  await expect(done, 'no value the page could not read').not.toContainText(/undefined|NaN|null|\[object/);
  await expect(page.getByTestId('export-reveal'), 'a browser cannot show the folder').toHaveCount(0);

  await done.getByRole('button', { name: 'Export again' }).click();
  await expect(page.getByTestId('export-name')).toHaveValue('Plain Bounce');
});

test('export-report: a song that cannot be made says why, and Back leads to the dialog @web', async ({ page }) => {
  await page.addInitScript(() => {
    const real = OfflineAudioContext.prototype.startRendering;
    OfflineAudioContext.prototype.startRendering = function (this: OfflineAudioContext) {
      return (window as unknown as { refuse?: boolean }).refuse ? Promise.reject(new Error('There is not enough memory for this song.')) : real.call(this);
    };
  });
  await songInArranger(page, 'Refused');
  await openDialog(page);
  await page.evaluate(() => Object.assign(window, { refuse: true }));
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-failed')).toContainText('not enough memory');
  await expect(page.getByTestId('export-done')).toHaveCount(0);
  await page.getByTestId('export-failed').getByRole('button', { name: 'Back' }).click();
  await expect(page.getByTestId('export-start')).toBeEnabled();
});

test('export-report: Cancel while the song is made says that nothing was written @web', async ({ page }) => {
  await page.addInitScript(() => {
    const real = OfflineAudioContext.prototype.startRendering;
    OfflineAudioContext.prototype.startRendering = async function (this: OfflineAudioContext) {
      if ((window as unknown as { hold?: boolean }).hold) await new Promise((resolve) => { setTimeout(resolve, 4000); });
      return real.call(this);
    };
  });
  await songInArranger(page, 'Stopped');
  await openDialog(page);
  await page.evaluate(() => Object.assign(window, { hold: true }));
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-progress')).toContainText('%');
  await page.getByTestId('export-cancel').click();
  await expect(page.getByTestId('export-failed')).toContainText('Export cancelled — nothing was written.');
});
