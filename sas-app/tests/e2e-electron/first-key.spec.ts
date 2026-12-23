import type { Page } from '@playwright/test';
import { apiReady } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, reopen, tool } from './tones';

/** While a song opens, the page shows no key or tempo that is not the song's. */

type Watching = { sasKeysSeen: Set<string> };
const seen = (page: Page): Promise<string[]> => page.evaluate(() => [...(window as unknown as Watching).sasKeysSeen]);

test.describe('The first key a song shows, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('from the first picture on, the key and tempo shown are the song\'s', async ({ page }, info) => {
    // Without a track: a scene's key is locked once it has one.
    const { sceneId } = await compose(page, name => info.outputPath(name), []);
    await tool(page, 'set_musical_context', { bpm: 97, key: 'D minor', chords: 'Dm - Gm', genre: 'house' });
    await page.addInitScript(() => {
      const keys = new Set<string>();
      Object.assign(window, { sasKeysSeen: keys });
      const look = (): void => {
        const bar = document.querySelector('[data-testid="musical-context"]');
        if (bar) keys.add(`${bar.getAttribute('data-key-tonic')} ${bar.getAttribute('data-key-mode')} ${/BPM:\d+/.exec(bar.textContent ?? '')?.[0]}`);
        requestAnimationFrame(look);
      };
      look();
    });
    // The stand-in's key was made up anew at every start and shown now and then for a tenth of a second.
    for (let open = 0; open < 8; open++) {
      await page.reload();
      await apiReady(page);
      await expect(page.getByTestId('musical-context')).toBeVisible();
      await page.waitForTimeout(700);
      expect(await seen(page), `reload ${open}`).toEqual(['D minor BPM:97']);
    }
    // Closed and opened again under a page that stays.
    for (let open = 0; open < 3; open++) {
      await reopen(page, sceneId);
      await page.waitForTimeout(700);
      expect(await seen(page), `opened again ${open}`).toEqual(['D minor BPM:97']);
    }
  });
});
