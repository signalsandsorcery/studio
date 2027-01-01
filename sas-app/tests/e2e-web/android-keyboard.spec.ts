import { _android } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { project } from '../flows/studio-page';
import { model, signedIn } from './helpers/described-scene';
import { cloudProjects } from './helpers/pretended-services';
import { launchStudio } from './helpers/studio-harness';

/** Android's own keyboard keeps the last word open until a space follows, and its Enter comes while it does. */
test('android-keyboard: Enter takes the name of a scene and sends its description @android', async ({ browser, webLabUrl }) => {
  test.skip(!process.env.ANDROID_SERIAL, 'The keyboard of an Android device is needed: playwright.android.config.ts');
  const device = (await _android.devices({ port: Number(process.env.ANDROID_ADB_SERVER_PORT ?? 5037) })).find((one) => one.serial() === process.env.ANDROID_SERIAL)!;
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  const ENTER = 'input keyevent 66';
  try {
    await page.addInitScript(() => {
      window.addEventListener('keydown', ({ key, isComposing }) => { if (key === 'Enter') (window as unknown as { open: boolean }).open = isComposing; }, true);
    });
    await signedIn(page);
    await cloudProjects(page);
    await model(page);
    await launchStudio(page, { url: webLabUrl, viewport: { width: 412, height: 839 }, e2eTestMode: true });
    await page.getByTestId('mobile-stage-tab-scenes').tap();
    const name = page.getByTestId('vertical-scene-nav-scene').first().getByPlaceholder('Scene Name');
    for (const word of ['Samba', 'Bass']) {
      await name.tap();
      await expect.poll(async () => String(await device.shell('dumpsys input_method')), { message: 'the keyboard is up' }).toContain('mInputShown=true');
      await name.evaluate((field: HTMLInputElement) => field.select());
      await device.shell(`input text ${word}`);
      await expect(name).toHaveValue(word);
      await page.waitForTimeout(500); // the keyboard takes the word up
      await device.shell(ENTER);
      await expect(name, 'Enter leaves the field').not.toBeFocused();
      expect(await page.evaluate(() => (window as unknown as { open: boolean }).open), 'the word was still open: this is what the test is for').toBe(true);
      await expect.poll(async () => JSON.stringify(await project(page))).toContain(`"${word}"`);
    }
    await page.getByTestId('mobile-stage-tab-chords').tap();
    await page.getByTestId('contract-description-input').tap();
    await device.shell('input text bossa');
    await expect(page.getByTestId('contract-description-input')).toHaveValue('bossa');
    await page.waitForTimeout(500);
    await device.shell(ENTER);
    await expect(page.getByTestId('musical-context')).toContainText('Bb minor', { timeout: 20_000 });
  } finally {
    await context.close(); // the device stays open: the fixture holds the same one
  }
});
