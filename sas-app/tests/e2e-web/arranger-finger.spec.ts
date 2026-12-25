/** The Arranger with a finger: rows one can hit, and the tools that a mouse finds in the corner, the palette and the keys. */
import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

type Lab = { electronAPI: { pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<unknown> } } };

async function openWithTracks(page: Page, width: number, height: number): Promise<void> {
  await bootstrapWorkstation(page);
  await page.evaluate(async () => {
    const host = (window as unknown as Lab).electronAPI.pluginHost;
    for (const name of ['Low', 'High', 'Lead']) await host.invoke('@signalsandsorcery/bass-generator', 'createTrack', [{ name }]);
  });
  await page.setViewportSize({ width, height });
  await page.getByTestId('deck-collapse-arranger').first().click();
  await page.getByTestId('arrangement-start').click();
  await expect(page.getByTestId('arrangement-finger-tools'), 'the first arrangement is made').toBeVisible({ timeout: 20_000 });
}

test('on a phone the Arranger has its tools under the thumb, and rows a finger can hit @web @mobile', async ({ page }) => {
  await openWithTracks(page, 360, 800);
  const pane = page.getByTestId('arrangement-pane');
  const tools = page.getByTestId('arrangement-finger-tools');
  for (const button of await tools.getByRole('button').all()) {
    const box = (await button.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
    expect(box.y + box.height).toBeLessThanOrEqual(800);
  }
  // Both at once: the page may still be scrolling to the Arranger.
  const high = await pane.getByText('High', { exact: true }).elementHandle();
  const apart = await pane.getByText('Low', { exact: true }).evaluate((low, high) => high!.getBoundingClientRect().y - low.getBoundingClientRect().y, high);
  expect(apart, 'from one row to the next').toBeCloseTo(40, 1);

  await expect(pane.getByText('A2', { exact: true })).toHaveCount(0);
  await tools.getByRole('button', { name: 'Add' }).click();
  const sheet = pane.getByRole('dialog', { name: 'Add to the arrangement' });
  await sheet.getByRole('button').nth(1).click();
  await expect(pane.getByText('A2', { exact: true }), 'the scene is in the song once more').toBeVisible();
  await expect(page.getByTestId('arrangement-undo')).toBeEnabled();
});

test("a tap on a track's name opens its menu and presses nothing in it @web @mobile", async ({ page, browserName }) => {
  test.skip(browserName !== undefined && browserName !== 'chromium', 'the touch is made with Chromium\'s own tools');
  await openWithTracks(page, 360, 800);
  const pane = page.getByTestId('arrangement-pane');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  const touch = async (what: ReturnType<Page['getByText']>): Promise<void> => {
    await what.click({ trial: true }); // in its place: the page still scrolls to the Arranger as it opens
    const { x, y, width, height } = (await what.boundingBox())!;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x + width / 2, y: y + height / 2 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  await touch(pane.getByText('High', { exact: true }));
  const menu = pane.getByRole('menu', { name: 'High' });
  await page.waitForTimeout(500); // the browser's own click has come by now
  await expect(menu).toBeVisible();
  await expect(page.getByTestId('arrangement-undo'), 'nothing was changed').toBeDisabled();
  await touch(menu.getByRole('menuitem', { name: 'Solo High', exact: true }));
  await expect(menu).toHaveCount(0);
  await expect(page.getByTestId('arrangement-undo')).toBeEnabled();
});

test('with a mouse on a wide page the Arranger is as it was @web', async ({ page }) => {
  await bootstrapWorkstation(page);
  await page.getByTestId('deck-collapse-arranger').first().click();
  await page.getByTestId('arrangement-start').click();
  await expect(page.locator('[data-sas-part="palette"]')).toBeVisible();
  await expect(page.getByTestId('arrangement-finger-tools')).toHaveCount(0);
});
