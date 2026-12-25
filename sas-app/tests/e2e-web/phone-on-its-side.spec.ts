/** A phone held sideways: a new song says at once how to begin. */
import type { Locator } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';

/** Seen whole, and a finger on any corner of it hits it. */
const inSight = (one: Locator): Promise<boolean> => one.evaluate((element) => {
  const { left, right, top, bottom } = element.getBoundingClientRect();
  return [[left + 3, top + 3], [right - 3, top + 3], [left + 3, bottom - 3], [right - 3, bottom - 3]]
    .every(([x, y]) => element.contains(document.elementFromPoint(x!, y!)));
});

test('the first field stays in sight when another scroll is still under way @web @mobile', async ({ page }) => {
  await page.addInitScript(() => {
    const into = Element.prototype.scrollIntoView;
    let carried = false;
    Element.prototype.scrollIntoView = function (this: Element, how?: boolean | ScrollIntoViewOptions) {
      into.call(this, how);
      if (carried || this.getAttribute('data-testid') !== 'contract-description-input') return;
      carried = true;
      for (let box = this.parentElement; box; box = box.parentElement) if (box.scrollTop > 0) box.scrollTo({ top: 0, behavior: 'smooth' });
      (window as unknown as { carried: boolean }).carried = true;
    };
  });
  await launchStudio(page, { viewport: { width: 844, height: 390 }, e2eTestMode: true });
  await page.waitForFunction(() => (window as unknown as { carried?: boolean }).carried);
  await page.waitForTimeout(1_500);
  expect(await inSight(page.getByTestId('contract-description-input'))).toBe(true);
});

for (const [width, height] of [[844, 390], [740, 360], [640, 480], [1024, 480]] as const) {
  test(`at ${width}x${height} a new song shows where to begin, and the strip below leads back there @web @mobile`, async ({ page }) => {
    const errors = await launchStudio(page, { viewport: { width, height }, e2eTestMode: true });
    const field = page.getByTestId('contract-description-input');
    const send = page.getByTestId('contract-description-submit');
    await expect.poll(() => inSight(field), 'the field is in sight without a gesture').toBe(true);
    await expect.poll(() => inSight(send), 'and Send beside it').toBe(true);

    // Somebody looks at the scenes, and presses the strip.
    const scenes = page.getByTestId('accordion-header-scenes');
    await scenes.scrollIntoViewIfNeeded();
    await field.blur();
    await page.getByTestId('left-deck-scene-tab-source-contract-cta').click();
    await expect(field).toBeFocused();
    await expect.poll(() => inSight(field)).toBe(true);
    await expect.poll(() => inSight(send)).toBe(true);

    // The title of Scenes folds them, and there is room.
    await scenes.scrollIntoViewIfNeeded();
    await scenes.click();
    await expect(scenes).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(() => inSight(field)).toBe(true);
    await errors.assertClean();
  });
}
