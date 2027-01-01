import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { arrangement, arrangeSong, reopen } from './arranged';
import { isolated } from './isolated-profile';
import { tool } from './tones';

/* Writing a song's words on Desktop: what is typed is kept, a lock stays with its line, and Undo takes back words only. */

type Section = { instanceId: string; lines: string[]; locks: number[]; role: string | null };
const words = async (page: Page) => (await tool(page, 'lyrics_get', {})) as unknown as { description: string; sections: Section[] };
const openWords = async (page: Page) => {
  await page.getByRole('button', { name: 'Lyrics' }).click();
  await expect(page.getByTestId('lyrics-tab')).toBeVisible();
};

test.describe('The words of a song', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);

  test('written, changed, locked, undone, and there again after the project is closed and opened', async ({ page }, info) => {
    await arrangeSong(page, name => info.outputPath(name));
    page.setDefaultTimeout(15_000);
    await openWords(page);
    const [verse, chorus] = (await words(page)).sections.map(s => s.instanceId);
    const song = await arrangement(page);
    const is = (lines: string[], locks: number[], why: string) =>
      expect.poll(async () => { const [s] = (await words(page)).sections; return { lines: s!.lines, locks: s!.locks }; }, why).toEqual({ lines, locks });

    await page.getByTestId(`lyrics-write-words-${verse}`).click();
    const text = page.getByTestId(`lyrics-lines-${verse}`);
    await text.click();
    await text.pressSequentially('The rain is over\nThe road is dry\n');
    await is(['The rain is over', 'The road is dry'], [], 'typed words are kept while the cursor is still in the field');
    await expect(text, 'and typing goes on where it was').toHaveValue('The rain is over\nThe road is dry\n');
    await text.pressSequentially('I am going home');
    await text.blur();
    await is(['The rain is over', 'The road is dry', 'I am going home'], [], 'leaving the field keeps the rest');

    const lock = page.getByTestId(`lyrics-lock-${verse}-1`);
    const locked = Date.now();
    await lock.click();
    await expect(lock).toContainText('\u{1F512}');
    const shown = Date.now() - locked;
    console.log(`a lock shows after ${shown} ms`);
    expect(shown, 'a lock answers at once, not with the next save of the project').toBeLessThan(1_500);
    await text.fill('Listen\nThe rain is over\nThe road is dry\nI am going home');
    await text.blur();
    await is(['Listen', 'The rain is over', 'The road is dry', 'I am going home'], [2], 'the lock stays with its line');

    await page.getByTestId(`lyrics-lock-${verse}-0`).click();
    await is(['Listen', 'The rain is over', 'The road is dry', 'I am going home'], [0, 2], 'a second lock');
    await page.keyboard.press('ControlOrMeta+z');
    await is(['Listen', 'The rain is over', 'The road is dry', 'I am going home'], [2], 'Undo takes the second lock back');
    await page.getByTestId('lyrics-undo').click();
    await is(['The rain is over', 'The road is dry', 'I am going home'], [1], 'then the new line');
    await page.getByTestId('lyrics-redo').click();
    await is(['Listen', 'The rain is over', 'The road is dry', 'I am going home'], [2], 'Redo makes it again');
    expect(await arrangement(page), 'the arrangement was not touched').toEqual(song);

    const about = page.getByTestId('lyrics-description');
    await about.fill('A night train home');
    await page.getByTestId(`lyrics-write-words-${chorus}`).click();
    await page.getByTestId(`lyrics-lines-${chorus}`).fill('Home, home');
    await page.getByRole('button', { name: 'Arrangement', exact: true }).click();
    await reopen(page); // at once: what was typed last is on its way
    if (await page.getByRole('button', { name: 'Show arranger' }).isVisible()) await page.getByRole('button', { name: 'Show arranger' }).click();
    await openWords(page);
    await expect(text).toHaveValue('Listen\nThe rain is over\nThe road is dry\nI am going home');
    await expect(page.getByTestId(`lyrics-lock-${verse}-2`)).toContainText('\u{1F512}');
    await expect(about).toHaveValue('A night train home');
    await expect(page.getByTestId(`lyrics-lines-${chorus}`)).toHaveValue('Home, home');
  });
});
