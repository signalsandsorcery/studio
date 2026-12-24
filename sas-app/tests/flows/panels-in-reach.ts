import { expect, type Page } from '@playwright/test';

/**
 * At the size the Desktop window opens with, with the arranger open and the list of scenes unfolded, a panel can be
 * scrolled to with the wheel, opened, and its Create button pressed. The scene has chords and one track in Synths.
 */
export async function reachAPanel(page: Page): Promise<void> {
  const scenes = page.getByTestId('accordion-header-scenes');
  const synths = page.getByTestId('accordion-section-synths');
  if ((await scenes.getAttribute('aria-expanded')) === 'false') await scenes.click();
  await expect(page.getByTestId('workstation-row-arrangement')).toHaveAttribute('data-collapsed', 'false');
  let was = '';
  await expect.poll(async () => { const now = JSON.stringify(await page.getByTestId('accordion-container').boundingBox()), still = now === was; was = now; return still; },
    { message: 'the rows stand still', intervals: [300] }).toBe(true);
  await expect(scenes).toHaveAttribute('aria-expanded', 'true');
  await expect(synths.locator('[aria-expanded]').first()).toHaveAttribute('aria-expanded', 'false');

  /** The wheel over the middle of the column, until a hand on the middle of the control meets it. */
  const scrollTo = async (selector: string): Promise<{ x: number; y: number }> => {
    const met = () => page.evaluate((wanted) => {
      const control = document.querySelector(wanted)!;
      const { x, y, width, height } = control.getBoundingClientRect();
      const at = { x: x + Math.min(width / 2, 60), y: y + height / 2 };
      const on = document.elementFromPoint(at.x, at.y);
      return on && control.contains(on) ? at : null;
    }, selector);
    const column = (await page.getByTestId('accordion-container').boundingBox())!;
    await page.mouse.move(column.x + column.width / 2, column.y + column.height - 20);
    for (let turn = 0; turn < 60; turn++) {
      const at = await met();
      if (at) return at;
      await page.mouse.wheel(0, 60);
      await page.waitForTimeout(60);
    }
    throw Error(`${selector} cannot be scrolled to`);
  };

  const title = await scrollTo('[data-testid="accordion-section-synths"] [aria-expanded]');
  expect((await page.getByTestId('accordion-panel-rail').boundingBox())!.height, 'the panels keep a height').toBeGreaterThanOrEqual(200);
  await page.mouse.click(title.x, title.y);
  await expect(synths.locator('[aria-expanded]').first()).toHaveAttribute('aria-expanded', 'true');
  await page.waitForTimeout(1_200); // the panel slides open and to its place
  await synths.getByTestId('sdk-prompt-input').first().fill('steady keys');
  const create = '[data-testid="accordion-section-synths"] [data-testid="sdk-generate-button"]';
  await expect(page.locator(create).first()).toBeEnabled();
  await page.evaluate((selector) => document.querySelector(selector)!.addEventListener('click', (event) => {
    event.stopImmediatePropagation(); // pressed: nobody is asked to make notes here
    (window as unknown as { pressed?: boolean }).pressed = true;
  }, { capture: true }), create);
  const button = await scrollTo(create);
  await page.mouse.click(button.x, button.y);
  expect(await page.evaluate(() => (window as unknown as { pressed?: boolean }).pressed), 'Create is pressed').toBe(true);
}
