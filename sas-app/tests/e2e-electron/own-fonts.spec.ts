import { test } from './fixtures/electron-fixture';
import { fontsShipped, startsOfflineInItsOwnFonts } from '../flows/own-fonts';
import { isolated } from './isolated-profile';

// The same check as ../e2e-web/own-fonts.spec.ts, on the desktop page.
test('Studio starts in its own fonts and asks no outside host', async ({ page }) => {
  test.skip(!isolated, 'Dedicated isolated native CI runner required');
  test.skip(!fontsShipped, 'The font files are not in the repository yet');
  await startsOfflineInItsOwnFonts(page);
});
