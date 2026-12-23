import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, PARTS } from './tones';

test.describe('The lyrics of a song', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('the Lyrics tab opens, and what the song is about stays', async ({ page }, info) => {
    await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
    await page.getByRole('button', { name: 'Show arranger' }).click();
    await page.getByTestId('arrangement-start').click();
    const open = async () => {
      await page.getByRole('button', { name: 'Lyrics' }).click();
      await expect(page.getByTestId('lyrics-tab')).toBeVisible();
    };
    await open();
    const about = page.getByTestId('lyrics-description');
    await about.fill('A night train home');
    await about.blur();
    await page.reload();
    if (await page.getByRole('button', { name: 'Show arranger' }).isVisible()) await page.getByRole('button', { name: 'Show arranger' }).click();
    await open();
    await expect(about).toHaveValue('A night train home');
  });
});
