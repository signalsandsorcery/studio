import { test } from '../e2e-electron/fixtures/web-fixture';
import { fontsShipped, startsOfflineInItsOwnFonts } from '../flows/own-fonts';

test('Studio starts in its own fonts and asks no outside host @web', async ({ page }) => {
  test.skip(!fontsShipped, 'The font files are not in the repository yet');
  await startsOfflineInItsOwnFonts(page);
});
