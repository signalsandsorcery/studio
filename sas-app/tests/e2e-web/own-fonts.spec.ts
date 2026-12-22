import { test } from '../e2e-electron/fixtures/web-fixture';
import { startsOfflineInItsOwnFonts } from '../flows/own-fonts';

test('Studio starts in its own fonts and asks no outside host @web', async ({ page }) => {
  await startsOfflineInItsOwnFonts(page);
});
