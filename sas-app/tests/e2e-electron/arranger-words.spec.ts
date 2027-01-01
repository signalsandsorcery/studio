import { expect, test } from './fixtures/electron-fixture';
import { arrangeSong } from './arranged';
import { isolated } from './isolated-profile';
import { tool } from './tones';

/** What the Arranger says above a song can be copied and closed, and its Cloud tab leads to the sign-in and the browser. */

test.describe('The words of the Arranger in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('a notice and a refusal are copied as they are written; the Cloud tab shows the way in and gives the song back', async ({ page, electronApp }, info) => {
    await arrangeSong(page, name => info.outputPath(name));
    page.setDefaultTimeout(15_000);
    const pane = page.getByTestId('arrangement-pane');
    // The clipboard is this computer's own, so the copy ends here.
    await page.evaluate(() => { navigator.clipboard.writeText = async (text: string) => { (window as unknown as { copied?: string }).copied = text; }; });
    const copied = () => page.evaluate(() => (window as unknown as { copied?: string }).copied);

    // A loop on a section that is then deleted.
    await pane.locator('[data-sas-part="loop-instance"]').last().click({ position: { x: 3, y: 6 } }); // of a section of one bar, the grip covers the rest
    await page.getByTestId('arrangement-play').click();
    await expect(page.getByTestId('arrangement-play')).toHaveText('Stop');
    await tool(page, 'arrangement_delete_instance', { index: 1 });
    const copy = page.getByTestId('arrangement-notice-copy');
    await expect(copy).toBeVisible();
    const said = 'Looping stopped: the arrangement now ends before the loop does.';
    await expect(pane.getByText(said)).toBeVisible();
    await copy.click();
    await expect.poll(copied).toBe(said);
    await page.getByTestId('arrangement-play').click();

    // The Cloud tab of somebody who is not signed in. The browser of whoever sits here is not opened.
    await electronApp.evaluate(({ shell }) => { shell.openExternal = async address => { (globalThis as { opened?: string }).opened = address; }; });
    await page.getByTestId('arrangement-tab-cloud').click();
    await expect(pane.getByText('Sign in to reach your cloud arrangements, mixes, and Ableton exports.')).toBeVisible();
    await expect(pane.getByRole('button', { name: 'SYNC' }), 'nothing to send').toBeDisabled();
    await pane.getByRole('button', { name: 'open in browser' }).click();
    await expect.poll(() => electronApp.evaluate(() => (globalThis as { opened?: string }).opened)).toMatch(/^https:\/\//);
    await page.getByTestId('arrangement-tab-arrangement').click();
    await expect(pane.locator('[data-sas-part="instance"]'), 'the song is there as it was').toHaveCount(1);

    // A fault of the engine, as the app tells it to the page: none can be made here at will.
    const fault = 'The arrangement could not be played. Press Play to try again.';
    await electronApp.evaluate(({ BrowserWindow }, userMessage) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send('arrangement:playback-event', { type: 'error', stage: 'patch', message: 'x', userMessage });
    }, fault);
    const refused = page.getByTestId('arrangement-error-copy');
    await refused.click();
    await expect.poll(copied).toBe(fault);
    await pane.getByText(fault).locator('..').getByRole('button', { name: 'Close' }).click();
    await expect(refused).toHaveCount(0);
  });
});
