/** While a song opens, the page shows no key or tempo that is not the song's. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openNewProject } from './helpers/page-host';

test("first-key: from the first picture on, the key and tempo shown are the song's @web", async ({ page }) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    const seen = new Set<string>();
    Object.assign(window, { sasKeysSeen: seen });
    const look = (): void => {
      const bar = document.querySelector('[data-testid="musical-context"]');
      if (bar) seen.add(`${bar.getAttribute('data-key-tonic')} ${bar.getAttribute('data-key-mode')} ${/BPM:\d+/.exec(bar.textContent ?? '')?.[0]}`);
      requestAnimationFrame(look);
    };
    look();
  });
  await openNewProject(page, 'First key');
  // The stand-in's key was made up anew at every start and shown now and then for a tenth of a second.
  for (let open = 0; open < 8; open++) {
    await page.reload();
    await expect(page.getByTestId('musical-context')).toBeVisible();
    await page.waitForTimeout(700);
    expect(await page.evaluate(() => [...(window as unknown as { sasKeysSeen: Set<string> }).sasKeysSeen])).toEqual(['C major BPM:120']);
  }
});
