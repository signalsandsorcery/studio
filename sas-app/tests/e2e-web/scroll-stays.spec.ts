/** A panel that opens scrolls itself into view. Somebody who turns the wheel meanwhile goes where they scroll to. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openPanel } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

test('scroll-stays: the wheel turned while a panel opens is not lost @web', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 420 });
  const { plugin } = await openNewProject(page, 'Scrolling');
  for (const name of ['One', 'Two', 'Three', 'Four']) await plugin('createTrack', [{ name }]);
  const header = page.getByTestId('accordion-section-synths').locator('[aria-expanded]').first();
  const list = page.locator('.overflow-y-auto').filter({ has: header }).last();
  /** Opens the panel from the top of the list; with `wheel`, turned back up as soon as it moves. Where it stands at last. */
  const opened = async (wheel: number): Promise<number> => {
    await openPanel(page, 'drums');
    await page.waitForTimeout(700);
    await list.evaluate((el) => el.scrollTo({ top: 0, behavior: 'instant' }));
    const box = (await list.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const moved = list.evaluate((el) => new Promise<void>((resolve) => el.addEventListener('scroll', () => resolve(), { once: true })));
    await header.dispatchEvent('click');
    await moved;
    if (wheel) for (let i = 0; i < 4; i += 1) await page.mouse.wheel(0, wheel);
    await page.waitForTimeout(1300);
    return list.evaluate((el) => el.scrollTop);
  };
  const alone = await opened(0);
  expect(alone, 'the panel comes into view').toBeGreaterThan(30);
  expect(await opened(-60), 'the wheel has the last word').toBeLessThan(alone - 30);
});
