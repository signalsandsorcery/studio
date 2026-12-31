/** The Arranger with a finger: rows one can hit, and the tools that a mouse finds in the corner, the palette and the keys. */
import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { standsStill } from '../flows/studio-page';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';
import { onlyOnDesktop } from './helpers/web-surface';

onlyOnDesktop('The timeline', 'arranger-edits.spec.ts (with a mouse)');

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
  await standsStill(page.getByTestId('arrangement-pane')); // the page scrolls to it as it opens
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
  const [low, high] = [(await pane.getByText('Low', { exact: true }).boundingBox())!, (await pane.getByText('High', { exact: true }).boundingBox())!];
  expect(high.y - low.y, 'from one row to the next').toBeCloseTo(40, 1);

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
    await standsStill(what);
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

test('a finger pulls a scene out of the sheet to the place it shall have @web @mobile', async ({ page, browserName }) => {
  test.skip(browserName !== undefined && browserName !== 'chromium', 'the touch is made with Chromium\'s own tools');
  await openWithTracks(page, 360, 800);
  const pane = page.getByTestId('arrangement-pane');
  const sheet = pane.getByRole('dialog', { name: 'Add to the arrangement' });
  await page.getByTestId('arrangement-finger-tools').getByRole('button', { name: 'Add' }).click();
  const chip = (await sheet.getByRole('button').nth(1).boundingBox())!;
  const lanes = (await pane.locator('[data-sas-part="lanes"]').boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  const from = { x: chip.x + chip.width / 2, y: chip.y + chip.height / 2 };
  const pull = async (to: { x: number; y: number }): Promise<void> => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
    for (let i = 1; i <= 12; i++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from.x + ((to.x - from.x) * i) / 12, y: from.y + ((to.y - from.y) * i) / 12 }] });
      await page.waitForTimeout(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  await pull({ x: from.x, y: from.y + 80 });
  await expect(sheet, 'up and down is for the sheet').toBeVisible();
  await expect(page.getByTestId('arrangement-undo')).toBeDisabled();

  await pull({ x: lanes.x + 4, y: lanes.y + 60 });
  await expect(pane.getByText('A2', { exact: true }), 'the scene is in the song once more').toBeVisible();
  await expect(sheet).toHaveCount(0);
});

test('on a narrow page Match, Export and Publish are behind one button @web @mobile', async ({ page }) => {
  await openWithTracks(page, 360, 800);
  const more = page.getByTestId('arrangement-more');
  const items = page.getByTestId('arrangement-more-items');
  await expect(items).toBeHidden();
  expect((await page.getByTestId('arrangement-header').boundingBox())!.height).toBeLessThanOrEqual(110);
  await more.click();
  for (const id of ['kick-levels-run', 'arrangement-export']) {
    const box = (await items.getByTestId(id).boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(40);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
  }
  await page.getByTestId('arrangement-tab-arrangement').click();
  await expect(items).toBeHidden();
  // The narrowest phone: the open menu, and every button in it, is on the screen.
  await page.setViewportSize({ width: 320, height: 568 });
  await more.click();
  const beside = await items.evaluate((menu) => [menu, ...menu.querySelectorAll('button')]
    .filter((one) => (one as HTMLElement).checkVisibility({ visibilityProperty: true }))
    .map((one) => ({ one, box: one.getBoundingClientRect() }))
    .filter(({ one, box }) => box.left < 0 || box.right > innerWidth || box.bottom > innerHeight || one.scrollWidth > one.clientWidth + 1)
    .map(({ one, box }) => `${one.getAttribute('data-testid')}: ${Math.round(box.left)} to ${Math.round(box.right)}, down to ${Math.round(box.bottom)}`));
  expect(beside, 'beside the screen, or words cut off').toEqual([]);
  await items.getByTestId('arrangement-export').click();
  await expect(page.getByRole('dialog', { name: 'Export the arrangement' })).toBeVisible();
});

test('with a mouse on a wide page the Arranger is as it was @web', async ({ page }) => {
  await bootstrapWorkstation(page);
  await page.getByTestId('deck-collapse-arranger').first().click();
  await page.getByTestId('arrangement-start').click();
  await expect(page.locator('[data-sas-part="palette"]')).toBeVisible();
  await expect(page.getByTestId('arrangement-finger-tools')).toHaveCount(0);
});
